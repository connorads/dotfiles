//go:build darwin

package sqlitedesktop

import (
	"os"
	"syscall"
)

// sfDataless is macOS's SF_DATALESS flag (0x40000000) indicating an evicted/cloud-only stub file.
const sfDataless = 0x40000000

func isDatalessStub(path string) (bool, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return false, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false, nil
	}
	return st.Flags&sfDataless != 0, nil
}
