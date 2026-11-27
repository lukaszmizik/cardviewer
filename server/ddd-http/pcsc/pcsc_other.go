//go:build !windows

package pcsc

func Open(string) error {
	return &Error{Code: "unsupported", Message: "Čtení přes ovladač Windows je jen na Windows."}
}

func Transmit(string, []byte) ([]byte, error) {
	return nil, &Error{Code: "unsupported", Message: "Čtení přes ovladač Windows je jen na Windows."}
}

func Close(string) error {
	return nil
}
