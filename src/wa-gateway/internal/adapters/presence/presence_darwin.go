//go:build darwin

package presence

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework LocalAuthentication

#include <stdlib.h>
int wa_verify_touch_id(const char *reason_utf8, char **err_out);
*/
import "C"

import (
	"context"
	"fmt"
	"unsafe"

	"wa-gateway/internal/domain"
)

// LocalAuth calls macOS LocalAuthentication (Touch ID / Apple Watch / login password).
// Never falls back to allowing when policy evaluation fails or is unavailable.
type LocalAuth struct{}

func (LocalAuth) Verify(ctx context.Context, reason string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	cReason := C.CString(reason)
	defer C.free(unsafe.Pointer(cReason))

	var cErr *C.char
	ok := C.wa_verify_touch_id(cReason, &cErr)
	if cErr != nil {
		defer C.free(unsafe.Pointer(cErr))
	}
	if ok == 1 {
		return nil
	}
	if cErr != nil {
		return fmt.Errorf("%w: %s", domain.ErrPresenceDenied, C.GoString(cErr))
	}
	return domain.ErrPresenceDenied
}
