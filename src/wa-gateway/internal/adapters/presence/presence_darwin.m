#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#include <stdlib.h>
#include <string.h>

int wa_verify_touch_id(const char *reason_utf8, char **err_out) {
    @autoreleasepool {
        LAContext *context = [[LAContext alloc] init];
        NSError *canEvalErr = nil;
        if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&canEvalErr]) {
            if (err_out != NULL && canEvalErr != nil) {
                const char *msg = [[canEvalErr localizedDescription] UTF8String];
                if (msg != NULL) {
                    *err_out = strdup(msg);
                }
            }
            return 0;
        }

        NSString *reason = reason_utf8 ? [NSString stringWithUTF8String:reason_utf8] : @"Approve WhatsApp scope change";
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block int result = 0;
        __block NSError *evalErr = nil;

        [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
                localizedReason:reason
                          reply:^(BOOL success, NSError * _Nullable error) {
            result = success ? 1 : 0;
            evalErr = error;
            dispatch_semaphore_signal(sem);
        }];

        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        if (result == 0 && err_out != NULL && evalErr != nil) {
            const char *msg = [[evalErr localizedDescription] UTF8String];
            if (msg != NULL) {
                *err_out = strdup(msg);
            }
        }
        return result;
    }
}
