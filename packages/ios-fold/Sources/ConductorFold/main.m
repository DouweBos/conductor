// conductor-fold — sends vendor-defined HID events to a booted simulator's
// dtuhidd over CoreDevice's remote-HID channel, the route Xcode's Device Hub
// uses for the hinge slider and the foldable orientation picker.
//
// Usage: conductor-fold <UDID>, with a JSON plan on stdin:
//   {"usagePage":65377,"usage":91,"events":[{"atMs":0,"data":"<hex>"}, ...]}
// Each event's `data` is sent at `atMs` after the first. The record bytes are
// built by the CLI (src/drivers/ios-fold-wire.ts); this binary is transport only.
// Prints one JSON line: {"ok":true,"sent":N} or {"ok":false,"error":"..."}.
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <mach/mach.h>
#import <objc/message.h>
#import <xpc/xpc.h>

static NSString *const kFeature = @"com.apple.coredevice.feature.remote.hid.vendordefined";
static NSString *const kMessageType = @"IndigoVendorDefinedEvent";
static const unsigned long long kBooted = 3;
static const useconds_t kLingerMs = 500;

typedef xpc_object_t (*EndpointForPortFn)(mach_port_t, uint64_t, uint64_t);
typedef xpc_connection_t (*ConnectionForEndpointFn)(xpc_object_t);
typedef void (*EnableSim2HostFn)(xpc_connection_t);

static void reply(BOOL ok, NSString *error, NSUInteger sent) {
  NSDictionary *out = ok ? @{@"ok": @YES, @"sent": @(sent)} : @{@"ok": @NO, @"error": error ?: @"unknown"};
  NSData *json = [NSJSONSerialization dataWithJSONObject:out options:0 error:nil];
  fwrite(json.bytes, 1, json.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static int fail(NSString *error) {
  reply(NO, error, 0);
  return 1;
}

static NSString *developerDir(void) {
  NSString *env = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"];
  if (env.length) return env;
  NSTask *task = [NSTask new];
  task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcode-select"];
  task.arguments = @[@"-p"];
  NSPipe *pipe = [NSPipe pipe];
  task.standardOutput = pipe;
  if (![task launchAndReturnError:nil]) return @"/Applications/Xcode.app/Contents/Developer";
  NSData *data = [pipe.fileHandleForReading readDataToEndOfFile];
  [task waitUntilExit];
  NSString *path = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
  path = [path stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  return path.length ? path : @"/Applications/Xcode.app/Contents/Developer";
}

static id findDevice(NSString *udid, NSString **why) {
  if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW)) {
    *why = @"CoreSimulator not available";
    return nil;
  }
  Class contextClass = NSClassFromString(@"SimServiceContext");
  NSError *error = nil;
  id context = ((id(*)(id, SEL, NSString *, NSError **))objc_msgSend)(
      contextClass, NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"), developerDir(), &error);
  id set = context ? ((id(*)(id, SEL, NSError **))objc_msgSend)(
                         context, NSSelectorFromString(@"defaultDeviceSetWithError:"), &error)
                   : nil;
  if (!set) {
    *why = [NSString stringWithFormat:@"no CoreSimulator device set (%@)", error.localizedDescription ?: @"?"];
    return nil;
  }
  for (id device in [set valueForKey:@"devices"]) {
    if ([[[device valueForKey:@"UDID"] UUIDString] caseInsensitiveCompare:udid] == NSOrderedSame) return device;
  }
  *why = [NSString stringWithFormat:@"no simulator with UDID %@", udid];
  return nil;
}

/// dtuhidd never replies, so a link proves only that libxpc handed the message
/// over (barrier) and that the connection hasn't errored.
static xpc_connection_t openLink(id device, BOOL *broken, NSString **why) {
  EndpointForPortFn endpointForPort = (EndpointForPortFn)dlsym(RTLD_DEFAULT, "xpc_endpoint_create_mach_port_4sim");
  ConnectionForEndpointFn connectionForEndpoint =
      (ConnectionForEndpointFn)dlsym(RTLD_DEFAULT, "xpc_connection_create_from_endpoint");
  EnableSim2HostFn enableSim2Host = (EnableSim2HostFn)dlsym(RTLD_DEFAULT, "xpc_connection_enable_sim2host_4sim");
  if (!endpointForPort || !connectionForEndpoint || !enableSim2Host) {
    *why = @"this macOS has no libxpc simulator bridge";
    return NULL;
  }
  SEL lookup = NSSelectorFromString(@"lookup:error:");
  if (![device respondsToSelector:lookup]) {
    *why = @"SimDevice cannot look up guest services";
    return NULL;
  }
  NSError *error = nil;
  mach_port_t port = ((mach_port_t(*)(id, SEL, NSString *, NSError **))objc_msgSend)(device, lookup, kFeature, &error);
  if (port == MACH_PORT_NULL) {
    *why = [NSString stringWithFormat:@"remote HID is not running in the guest (%@) — is this a foldable on Xcode 27.1+?",
                                      error.localizedDescription ?: @"no such service"];
    return NULL;
  }
  // The endpoint doesn't take over our send right; the connection holds its own.
  xpc_object_t endpoint = endpointForPort(port, 0, 0);
  xpc_connection_t connection = endpoint ? connectionForEndpoint(endpoint) : NULL;
  mach_port_deallocate(mach_task_self(), port);
  if (!connection) {
    *why = @"dtuhidd refused the host connection";
    return NULL;
  }
  xpc_connection_set_event_handler(connection, ^(xpc_object_t event) {
    if (xpc_get_type(event) == XPC_TYPE_ERROR) *broken = YES;
  });
  enableSim2Host(connection);
  xpc_connection_resume(connection);
  return connection;
}

static NSData *dataFromHex(NSString *hex) {
  if (![hex isKindOfClass:NSString.class] || hex.length % 2) return nil;
  NSMutableData *data = [NSMutableData dataWithCapacity:hex.length / 2];
  for (NSUInteger i = 0; i < hex.length; i += 2) {
    unsigned int byte;
    NSScanner *scanner = [NSScanner scannerWithString:[hex substringWithRange:NSMakeRange(i, 2)]];
    if (![scanner scanHexInt:&byte]) return nil;
    uint8_t b = (uint8_t)byte;
    [data appendBytes:&b length:1];
  }
  return data;
}

static BOOL transmit(xpc_connection_t connection, BOOL *broken, uint64_t usagePage, uint64_t usage, NSData *data,
                     NSString **why) {
  xpc_object_t payload = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_uint64(payload, "usagePage", usagePage);
  xpc_dictionary_set_uint64(payload, "usage", usage);
  xpc_dictionary_set_uint64(payload, "version", 0);
  xpc_dictionary_set_data(payload, "data", data.bytes, data.length);
  xpc_object_t message = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_string(message, "featureIdentifier", kFeature.UTF8String);
  xpc_dictionary_set_string(message, "messageType", kMessageType.UTF8String);
  xpc_dictionary_set_bool(message, "isBarrier", false);
  xpc_dictionary_set_value(message, "payload", payload);
  xpc_connection_send_message(connection, message);

  dispatch_semaphore_t drained = dispatch_semaphore_create(0);
  xpc_connection_send_barrier(connection, ^{ dispatch_semaphore_signal(drained); });
  if (dispatch_semaphore_wait(drained, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC))) {
    *why = @"dtuhidd connection stalled";
    return NO;
  }
  if (*broken) {
    *why = @"dtuhidd connection interrupted";
    return NO;
  }
  return YES;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc != 2) return fail(@"usage: conductor-fold <UDID> < plan.json");
    NSString *udid = @(argv[1]);
    if (![[NSUUID alloc] initWithUUIDString:udid]) return fail(@"invalid UDID");

    NSData *input = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
    NSDictionary *plan = [NSJSONSerialization JSONObjectWithData:input options:0 error:nil];
    NSArray *events = [plan isKindOfClass:NSDictionary.class] ? plan[@"events"] : nil;
    NSNumber *usagePage = plan[@"usagePage"], *usage = plan[@"usage"];
    if (![events isKindOfClass:NSArray.class] || !events.count || ![usagePage isKindOfClass:NSNumber.class] ||
        ![usage isKindOfClass:NSNumber.class]) {
      return fail(@"bad plan: expected {usagePage, usage, events:[{atMs, data}]}");
    }

    NSString *why = nil;
    id device = findDevice(udid, &why);
    if (!device) return fail(why);
    if ([[device valueForKey:@"state"] unsignedLongLongValue] != kBooted) return fail(@"device not booted");

    // Written from libxpc's event queue, read here after each barrier.
    static BOOL broken = NO;
    xpc_connection_t connection = openLink(device, &broken, &why);
    if (!connection) return fail(why);

    // Absolute deadlines, so send time never stretches a sweep.
    uint64_t start = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
    NSUInteger sent = 0;
    for (NSDictionary *event in events) {
      NSData *data = [event isKindOfClass:NSDictionary.class] ? dataFromHex(event[@"data"]) : nil;
      if (!data.length) {
        xpc_connection_cancel(connection);
        return fail([NSString stringWithFormat:@"bad plan: event %lu has no data", (unsigned long)sent]);
      }
      uint64_t due = start + (uint64_t)MAX(0, [event[@"atMs"] doubleValue]) * NSEC_PER_MSEC;
      uint64_t now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
      if (due > now) usleep((useconds_t)((due - now) / NSEC_PER_USEC));
      if (!transmit(connection, &broken, usagePage.unsignedLongLongValue, usage.unsignedLongLongValue, data, &why)) {
        xpc_connection_cancel(connection);
        return fail([NSString stringWithFormat:@"%@ after %lu of %lu events", why, (unsigned long)sent,
                                               (unsigned long)events.count]);
      }
      sent++;
    }
    // dtuhidd only handles a peer's messages once its session is up, and a
    // cancel before then drops whatever is still queued.
    usleep(kLingerMs * 1000);
    xpc_connection_cancel(connection);
    reply(YES, nil, sent);
    return 0;
  }
}
