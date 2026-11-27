//go:build windows

package pcsc

import (
	"fmt"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

var (
	winscard       = syscall.NewLazyDLL("winscard.dll")
	procEstablish  = winscard.NewProc("SCardEstablishContext")
	procRelease    = winscard.NewProc("SCardReleaseContext")
	procList       = winscard.NewProc("SCardListReadersW")
	procConnect    = winscard.NewProc("SCardConnectW")
	procDisconnect = winscard.NewProc("SCardDisconnect")
	procTransmit   = winscard.NewProc("SCardTransmit")
)

const (
	scopeUser   = 0
	shareShared = 2
	protocolT0  = 1
	protocolT1  = 2
	leaveCard   = 0
	// LEAVE_CARD u této čtečky čeká na odpověď karty a u části karet se nevrátí.
	resetCard       = 1
	errNoReaders    = 0x8010002E
	errNoSmartCard  = 0x8010000C
	errTimeout      = 0x8010000A
	errSharing      = 0x8010000B
	errRemoved      = 0x80100069
	errUnresponsive = 0x80100066
	errUnavailable  = 0x80100017
)

type ioRequest struct {
	Protocol  uint32
	PciLength uint32
}

type session struct {
	context  uintptr
	card     uintptr
	protocol uint32
}

// current se mění jen uvnitř operations. Dokud volání Windows běží, brána další relaci nepustí.
var current *session

func Open(step string) error {
	_, err := operations.Run(step, RequestTimeout, func() ([]byte, error) {
		return nil, openNow()
	})
	return err
}

func Transmit(step string, apdu []byte) ([]byte, error) {
	return operations.Run(step, RequestTimeout, func() ([]byte, error) {
		return transmitNow(apdu)
	})
}

func Close(step string) error {
	_, err := operations.Run(step, CloseTimeout, func() ([]byte, error) {
		if err := closeLocked(); err != nil {
			return nil, err
		}
		return nil, nil
	})
	return err
}

func openNow() error {
	closeLocked()

	var ctx uintptr
	if status := call(procEstablish, uintptr(scopeUser), 0, 0, uintptr(unsafe.Pointer(&ctx))); status != 0 {
		return pcscStatus("open", "SCardEstablishContext", status)
	}

	readers, err := listReaders(ctx)
	if err != nil {
		_, _, _ = procRelease.Call(ctx)
		return err
	}
	if len(readers) == 0 {
		_, _, _ = procRelease.Call(ctx)
		return &Error{Code: "no_reader", Message: "Windows nenašel žádnou čtečku. Zkontrolujte kabel a ovladač Thales."}
	}

	reader := pickReader(readers)
	name, err := syscall.UTF16PtrFromString(reader)
	if err != nil {
		_, _, _ = procRelease.Call(ctx)
		return err
	}
	var card uintptr
	var protocol uint32
	status := call(procConnect,
		ctx,
		uintptr(unsafe.Pointer(name)),
		uintptr(shareShared),
		uintptr(protocolT0|protocolT1),
		uintptr(unsafe.Pointer(&card)),
		uintptr(unsafe.Pointer(&protocol)),
	)
	runtime.KeepAlive(name)
	if status != 0 {
		_, _, _ = procRelease.Call(ctx)
		return connectError(status)
	}
	current = &session{context: ctx, card: card, protocol: protocol}
	return nil
}

func transmitNow(apdu []byte) ([]byte, error) {
	if current == nil {
		return nil, &Error{Code: "open", Message: "Čtečka není připojená."}
	}
	if len(apdu) == 0 {
		return nil, &Error{Code: "protocol", Message: "Prázdný požadavek na kartu."}
	}
	pci := ioRequest{Protocol: current.protocol, PciLength: uint32(unsafe.Sizeof(ioRequest{}))}
	recv := make([]byte, 65536)
	recvLen := uint32(len(recv))
	status := call(procTransmit,
		current.card,
		uintptr(unsafe.Pointer(&pci)),
		uintptr(unsafe.Pointer(&apdu[0])),
		uintptr(len(apdu)),
		0,
		uintptr(unsafe.Pointer(&recv[0])),
		uintptr(unsafe.Pointer(&recvLen)),
	)
	runtime.KeepAlive(apdu)
	runtime.KeepAlive(recv)
	runtime.KeepAlive(&pci)
	if status != 0 {
		return nil, transmitError(status)
	}
	if recvLen > uint32(len(recv)) {
		recvLen = uint32(len(recv))
	}
	out := make([]byte, recvLen)
	copy(out, recv[:recvLen])
	return out, nil
}

func closeLocked() error {
	if current == nil {
		return nil
	}
	var disconnectStatus uintptr
	if current.card != 0 {
		disconnectStatus = call(procDisconnect, current.card, uintptr(resetCard))
	}
	if current.context != 0 {
		_, _, _ = procRelease.Call(current.context)
	}
	current = nil
	if disconnectStatus != 0 {
		return pcscStatus("protocol", "SCardDisconnect", disconnectStatus)
	}
	return nil
}

func call(proc *syscall.LazyProc, args ...uintptr) uintptr {
	r, _, _ := proc.Call(args...)
	return r
}

func listReaders(ctx uintptr) ([]string, error) {
	var count uint32
	status := call(procList, ctx, 0, 0, uintptr(unsafe.Pointer(&count)))
	if status == errNoReaders || count == 0 {
		return nil, nil
	}
	if status != 0 {
		return nil, pcscStatus("open", "SCardListReaders", status)
	}
	buf := make([]uint16, count)
	status = call(procList, ctx, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&count)))
	runtime.KeepAlive(buf)
	if status != 0 {
		return nil, pcscStatus("open", "SCardListReaders", status)
	}
	var readers []string
	start := 0
	for i, ch := range buf {
		if ch != 0 {
			continue
		}
		if i > start {
			readers = append(readers, syscall.UTF16ToString(buf[start:i+1]))
		}
		start = i + 1
	}
	return readers, nil
}

func pickReader(readers []string) string {
	for _, name := range readers {
		upper := strings.ToUpper(name)
		if strings.Contains(upper, "THALES") || strings.Contains(upper, "GEMALTO") || strings.Contains(upper, "SMART") {
			return name
		}
	}
	return readers[0]
}

func statusCode(status uintptr) string {
	return fmt.Sprintf("0x%X", status)
}

func pcscStatus(code string, callName string, status uintptr) error {
	hex := statusCode(status)
	return &Error{Code: code, Pcsc: hex, Message: fmt.Sprintf("%s selhal (PC/SC %s).", callName, hex)}
}

func connectError(status uintptr) error {
	hex := statusCode(status)
	switch status {
	case errNoSmartCard, errRemoved, errUnresponsive:
		return &Error{Code: "no_card", Pcsc: hex, Message: fmt.Sprintf("Ve čtečce není karta (PC/SC %s). Vložte kartu řidiče čipem napřed a čtení spusťte až potom.", hex)}
	case errSharing, errUnavailable:
		return &Error{Code: "blocked", Pcsc: hex, Message: fmt.Sprintf("Čtečku právě používá jiný program (PC/SC %s). Ukončete ho a zkuste to znovu.", hex)}
	case errTimeout:
		return &Error{Code: "timeout", Pcsc: hex, Message: fmt.Sprintf("Windows ukončil připojení čtečky vypršením limitu (PC/SC %s).", hex)}
	default:
		return &Error{Code: "open", Pcsc: hex, Message: fmt.Sprintf("Windows čtečku nepřipojil (PC/SC %s).", hex)}
	}
}

func transmitError(status uintptr) error {
	hex := statusCode(status)
	switch status {
	case errRemoved, errNoSmartCard:
		return &Error{Code: "no_card", Pcsc: hex, Message: fmt.Sprintf("Karta během čtení zmizela (PC/SC %s). Nechte ji ve čtečce až do konce.", hex)}
	case errUnresponsive:
		return &Error{Code: "protocol", Pcsc: hex, Message: fmt.Sprintf("Karta na požadavek neodpověděla (PC/SC %s). Stažení není dokončené.", hex)}
	case errTimeout:
		return &Error{Code: "timeout", Pcsc: hex, Message: fmt.Sprintf("Windows ukončil přenos s kartou vypršením limitu (PC/SC %s). Stažení není dokončené.", hex)}
	case errSharing, errUnavailable:
		return &Error{Code: "blocked", Pcsc: hex, Message: fmt.Sprintf("Čtečku právě používá jiný program (PC/SC %s). Ukončete ho a zkuste to znovu.", hex)}
	default:
		return &Error{Code: "protocol", Pcsc: hex, Message: fmt.Sprintf("Přenos s kartou selhal (PC/SC %s).", hex)}
	}
}
