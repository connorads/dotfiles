// uaf-prune: inspect and prune Apple Intelligence UnifiedAssetFramework model sets
// without disabling SIP.
//
// Usage:
//   uaf-prune status [--include-photos]
//   uaf-prune check [--include-photos]
//   uaf-prune prune [--dry-run] [--include-photos]

#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <objc/runtime.h>
#import <stdio.h>
#import <string.h>

static NSString *const kFrameworkPath =
    @"/System/Library/PrivateFrameworks/UnifiedAssetFramework.framework/UnifiedAssetFramework";
// macOS 27.3 restricts the subscription endpoint to Apple-signed binaries;
// siriknowledged's per-user service accepts the same operations on 27.2+ and 27.3+.
static NSString *const kUserService = @"com.apple.siri.uaf.service";
static NSString *const kSubscriptionService = @"com.apple.siri.uaf.subscription.service";
static NSString *const kProbeSet = @"dev.connorads.uaf-prune.probe-nonexistent";
static NSString *const kUAFErrorDomain = @"com.apple.UnifiedAssetFramework";
static const int64_t kProbeTimeoutSeconds = 10;
static const int64_t kResetTimeoutSeconds = 60;

@interface NSObject (UAFPrivate)
+ (id)defaultManager;
+ (NSXPCInterface *)defaultInterface;
+ (id)latestStatusForClients:(NSString *)name error:(NSError **)error;
- (id)getAssetSet:(NSString *)name;
- (NSString *)autoAssetType;
- (int64_t)downloadedFilesystemBytes;
- (oneway void)operationWithConfig:(NSDictionary *)configuration
                        completion:(void (^)(NSError *_Nullable))completion;
@end

typedef struct {
  __unsafe_unretained NSString *setName;
  __unsafe_unretained NSString *expectedType;
} AssetTarget;

static const AssetTarget kCoreTargets[] = {
    {@"com.apple.modelcatalog", @"com.apple.MobileAsset.UAF.FM.GenerativeModels"},
    {@"com.apple.MobileAsset.UAF.FM.Visual", @"com.apple.MobileAsset.UAF.FM.Visual"},
};

static const AssetTarget kPhotoTargets[] = {
    {@"com.apple.MobileAsset.UAF.Photos.SpatialPhotosRelive",
     @"com.apple.MobileAsset.UAF.Photos.SpatialPhotosRelive"},
    {@"com.apple.MobileAsset.UAF.Photos.MagicCleanup",
     @"com.apple.MobileAsset.UAF.Photos.MagicCleanup"},
};

static BOOL loadUAF(void) {
  if (dlopen(kFrameworkPath.fileSystemRepresentation, RTLD_NOW) == NULL) {
    fprintf(stderr, "uaf-prune: failed to load UnifiedAssetFramework: %s\n", dlerror());
    return NO;
  }
  return YES;
}

static NSString *resolvedAssetType(NSString *setName) {
  Class cfgCls = NSClassFromString(@"UAFConfigurationManager");
  if (![cfgCls respondsToSelector:@selector(defaultManager)]) return nil;
  id mgr = [cfgCls defaultManager];
  if (![mgr respondsToSelector:@selector(getAssetSet:)]) return nil;
  id assetSet = [mgr getAssetSet:setName];
  if (![assetSet respondsToSelector:@selector(autoAssetType)]) return nil;
  id assetType = [assetSet autoAssetType];
  return [assetType isKindOfClass:NSString.class] ? assetType : nil;
}

// Returns >= 0 on success, -1 if not present/unlocked, -2 on unexpected API error.
static int64_t queryDownloadedBytes(NSString *setName, NSError **outError) {
  Class autoCls = NSClassFromString(@"UAFAutoAssetManager");
  if (![autoCls respondsToSelector:@selector(latestStatusForClients:error:)]) {
    return -2;
  }
  NSError *err = nil;
  id status = [autoCls latestStatusForClients:setName error:&err];
  if (err != nil) {
    if (outError) *outError = err;
    NSString *desc = err.localizedDescription ?: @"";
    if ([desc containsString:@"NoSharedLock"] || [desc containsString:@"errno:2"]) {
      return -1;
    }
    return -2;
  }
  if (![status respondsToSelector:@selector(downloadedFilesystemBytes)]) {
    return -2;
  }
  return [status downloadedFilesystemBytes];
}

static BOOL isTransportError(NSError *err) {
  return err != nil && [err.domain isEqualToString:NSCocoaErrorDomain] &&
         (err.code == NSXPCConnectionInterrupted || err.code == NSXPCConnectionInvalid);
}

static NSError *makeError(NSString *msg) {
  return [NSError errorWithDomain:@"dev.connorads.uaf-prune"
                             code:1
                         userInfo:@{NSLocalizedDescriptionKey : msg}];
}

// Sends ResetAssetSets for a single non-empty set name.
// Passing an empty array resets every UAF set on the system, so never allow it.
static BOOL sendResetOnce(NSString *serviceName, NSString *setName, int64_t timeoutSec,
                          NSError **outError, BOOL *outTimedOut) {
  if (outTimedOut) *outTimedOut = NO;
  if (setName.length == 0) {
    if (outError) *outError = makeError(@"refusing to reset empty asset set");
    return NO;
  }

  Class ifaceCls = NSClassFromString(@"UAFXPCProxyServiceInterface");
  if (![ifaceCls respondsToSelector:@selector(defaultInterface)]) {
    if (outError) *outError = makeError(@"UAFXPCProxyServiceInterface unavailable");
    return NO;
  }

  NSXPCInterface *iface = [ifaceCls defaultInterface];
  SEL opSel = @selector(operationWithConfig:completion:);
  Protocol *proto = iface.protocol;
  if (proto == nil || (protocol_getMethodDescription(proto, opSel, YES, YES).name == NULL &&
                       protocol_getMethodDescription(proto, opSel, NO, YES).name == NULL)) {
    if (outError) *outError = makeError(@"UAF XPC protocol missing operationWithConfig:completion:");
    return NO;
  }

  NSXPCConnection *conn = [[NSXPCConnection alloc] initWithMachServiceName:serviceName options:0];
  conn.remoteObjectInterface = iface;
  [conn resume];

  dispatch_semaphore_t sem = dispatch_semaphore_create(0);
  __block NSError *replyErr = nil;
  __block BOOL finished = NO;
  void (^finish)(NSError *) = ^(NSError *e) {
    @synchronized(conn) {
      if (finished) return;
      finished = YES;
      replyErr = e;
    }
    dispatch_semaphore_signal(sem);
  };

  id proxy = [conn remoteObjectProxyWithErrorHandler:^(NSError *e) { finish(e); }];
  [proxy operationWithConfig:@{@"Operation" : @"ResetAssetSets", @"AssetSets" : @[ setName ]}
                  completion:^(NSError *e) { finish(e); }];

  long waitRes =
      dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, timeoutSec * NSEC_PER_SEC));
  [conn invalidate];

  if (waitRes != 0) {
    if (outTimedOut) *outTimedOut = YES;
    if (outError) *outError = makeError(@"XPC request timed out");
    return NO;
  }
  if (outError) *outError = replyErr;
  return replyErr == nil;
}

static NSString *probeService(NSError **outError) {
  for (NSString *svc in @[ kUserService, kSubscriptionService ]) {
    NSError *err = nil;
    BOOL timedOut = NO;
    (void)sendResetOnce(svc, kProbeSet, kProbeTimeoutSeconds, &err, &timedOut);
    if (timedOut) {
      if (outError) *outError = err;
      continue;
    }
    if ([err.domain isEqualToString:kUAFErrorDomain] && err.code == -1) {
      NSError *inner = err.userInfo[kProbeSet];
      if ([inner isKindOfClass:NSError.class] &&
          [inner.localizedFailureReason isEqualToString:@"Could not get config"]) {
        return svc;
      }
    }
    if (outError) *outError = err ?: makeError(@"unexpected empty reply to sentinel probe");
    if (!isTransportError(err)) {
      return nil;
    }
  }
  return nil;
}

static BOOL validateTargets(const AssetTarget *targets, size_t count) {
  for (size_t i = 0; i < count; i++) {
    NSString *actual = resolvedAssetType(targets[i].setName);
    if (![actual isEqualToString:targets[i].expectedType]) {
      fprintf(stderr, "uaf-prune: asset type mismatch for %s: expected %s, got %s\n",
              targets[i].setName.UTF8String, targets[i].expectedType.UTF8String,
              actual ? actual.UTF8String : "(nil)");
      return NO;
    }
  }
  return YES;
}

static size_t collectTargets(BOOL includePhotos, AssetTarget *outBuf) {
  size_t n = 0;
  for (size_t i = 0; i < sizeof(kCoreTargets) / sizeof(kCoreTargets[0]); i++) {
    outBuf[n++] = kCoreTargets[i];
  }
  if (includePhotos) {
    for (size_t i = 0; i < sizeof(kPhotoTargets) / sizeof(kPhotoTargets[0]); i++) {
      outBuf[n++] = kPhotoTargets[i];
    }
  }
  return n;
}

static void printUsage(FILE *stream) {
  fprintf(stream, "usage: uaf-prune <status|check|prune> [--dry-run] [--include-photos]\n");
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc < 2) {
      printUsage(stderr);
      return 2;
    }

    const char *cmd = argv[1];
    BOOL dryRun = NO;
    BOOL includePhotos = NO;
    for (int i = 2; i < argc; i++) {
      if (strcmp(argv[i], "--dry-run") == 0) {
        dryRun = YES;
      } else if (strcmp(argv[i], "--include-photos") == 0) {
        includePhotos = YES;
      } else if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
        printUsage(stdout);
        return 0;
      } else {
        fprintf(stderr, "uaf-prune: unknown option: %s\n", argv[i]);
        printUsage(stderr);
        return 2;
      }
    }

    BOOL isStatus = strcmp(cmd, "status") == 0;
    BOOL isCheck = strcmp(cmd, "check") == 0;
    BOOL isPrune = strcmp(cmd, "prune") == 0;
    if (!isStatus && !isCheck && !isPrune) {
      if (strcmp(cmd, "-h") == 0 || strcmp(cmd, "--help") == 0) {
        printUsage(stdout);
        return 0;
      }
      fprintf(stderr, "uaf-prune: unknown command: %s\n", cmd);
      printUsage(stderr);
      return 2;
    }

    if (!loadUAF()) return 1;

    AssetTarget targets[8];
    size_t count = collectTargets(includePhotos, targets);

    if (isStatus) {
      int64_t totalBytes = 0;
      for (size_t i = 0; i < count; i++) {
        NSString *actual = resolvedAssetType(targets[i].setName) ?: @"(unavailable)";
        NSError *err = nil;
        int64_t bytes = queryDownloadedBytes(targets[i].setName, &err);
        if (bytes >= 0) {
          totalBytes += bytes;
          printf("%6.2f GB  %-48s  %s\n", bytes / 1e9, targets[i].setName.UTF8String,
                 actual.UTF8String);
        } else if (bytes == -1) {
          printf("  0.00 GB  %-48s  %s (not downloaded)\n", targets[i].setName.UTF8String,
                 actual.UTF8String);
        } else {
          printf("     ? GB  %-48s  %s (error: %s)\n", targets[i].setName.UTF8String,
                 actual.UTF8String,
                 err ? err.localizedDescription.UTF8String : "unavailable");
        }
      }
      printf("total: %.2f GB (%lld bytes)\n", totalBytes / 1e9, totalBytes);
      return 0;
    }

    if (!validateTargets(targets, count)) return 1;

    NSError *probeErr = nil;
    NSString *svc = probeService(&probeErr);
    if (svc == nil) {
      fprintf(stderr, "uaf-prune: XPC probe failed: %s\n",
              probeErr ? probeErr.localizedDescription.UTF8String : "unknown error");
      return 1;
    }

    if (isCheck) {
      printf("ok: verified %zu asset set(s) and XPC endpoint %s\n", count, svc.UTF8String);
      return 0;
    }

    // prune
    int exitCode = 0;
    size_t resetCount = 0;
    size_t skipCount = 0;
    for (size_t i = 0; i < count; i++) {
      NSError *statErr = nil;
      int64_t bytes = queryDownloadedBytes(targets[i].setName, &statErr);
      if (bytes == 0 || bytes == -1) {
        printf("skip  %s (0.00 GB)\n", targets[i].setName.UTF8String);
        skipCount++;
        continue;
      }
      if (dryRun) {
        if (bytes > 0) {
          printf("dry-run  would reset %s (%.2f GB) via %s\n", targets[i].setName.UTF8String,
                 bytes / 1e9, svc.UTF8String);
        } else {
          printf("dry-run  would reset %s (size unknown) via %s\n", targets[i].setName.UTF8String,
                 svc.UTF8String);
        }
        continue;
      }

      NSError *resetErr = nil;
      BOOL timedOut = NO;
      BOOL ok = sendResetOnce(svc, targets[i].setName, kResetTimeoutSeconds, &resetErr, &timedOut);
      if (ok) {
        printf("reset  %s (was %.2f GB)\n", targets[i].setName.UTF8String,
               bytes > 0 ? bytes / 1e9 : 0.0);
        resetCount++;
      } else {
        fprintf(stderr, "uaf-prune: reset failed for %s: %s\n", targets[i].setName.UTF8String,
                resetErr ? resetErr.localizedDescription.UTF8String : "unknown error");
        exitCode = 1;
        if (timedOut || isTransportError(resetErr)) {
          fprintf(stderr, "uaf-prune: stopping after transport error or timeout\n");
          break;
        }
      }
    }

    if (!dryRun) {
      printf("done: reset=%zu skipped=%zu\n", resetCount, skipCount);
    }
    return exitCode;
  }
}
