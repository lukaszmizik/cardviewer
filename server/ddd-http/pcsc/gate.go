package pcsc

import (
	"errors"
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// Časový limit jednoho volání PC/SC. Zrušení HTTP požadavku SCardTransmit neukončí,
// proto po vypršení zůstane relace obsazená, dokud volání Windows samo neskončí.
const RequestTimeout = 15 * time.Second

// Zavření čtečky má vlastní kratší limit. SCardDisconnect se tím nezruší.
const CloseTimeout = 3 * time.Second

type Error struct {
	Code    string
	Message string
	Step    string
	Pcsc    string
}

func (e *Error) Error() string { return e.Message }

func ErrorCode(err error) string {
	var pcscErr *Error
	if errors.As(err, &pcscErr) && pcscErr.Code != "" {
		return pcscErr.Code
	}
	return "protocol"
}

func HTTPStatus(err error) int {
	switch ErrorCode(err) {
	case "no_card", "blocked", "no_reader", "busy":
		return 409
	case "timeout":
		return 504
	case "unsupported":
		return 501
	default:
		return 502
	}
}

// NormalizeStep pustí do diagnostiky jen krátký technický název kroku.
func NormalizeStep(step string) string {
	if step == "" {
		return ""
	}
	if len(step) > 40 {
		return "neznamy"
	}
	for _, r := range step {
		if (r < 'a' || r > 'z') && (r < '0' || r > '9') && r != '-' {
			return "neznamy"
		}
	}
	return step
}

func StepLabel(step string) string {
	switch step {
	case "select-gen2":
		return "výběr aplikace 2. generace"
	case "close":
		return "uzavření spojení se čtečkou"
	case "open":
		return "otevření čtečky"
	case "select-gen1":
		return "výběr aplikace tachografu"
	case "select-mf":
		return "výběr hlavního souboru"
	case "select-ef":
		return "výběr souboru na kartě"
	case "read":
		return "čtení souboru na kartě"
	case "decode":
		return "dekódování výpisu"
	default:
		return "požadavek na kartu"
	}
}

// callGate pouští na čtečku jen jedno volání Windows. Další relace se nespustí,
// dokud to předchozí, včetně volání po časovém limitu, samo neskončí.
type callGate struct {
	mu     sync.Mutex
	active bool
	step   string
}

var operations callGate

type callResult struct {
	b   []byte
	err error
}

func (g *callGate) Run(step string, timeout time.Duration, fn func() ([]byte, error)) ([]byte, error) {
	step = NormalizeStep(step)
	if step == "" {
		step = "transmit"
	}

	g.mu.Lock()
	if g.active {
		running := g.step
		g.mu.Unlock()
		return nil, &Error{
			Code: "busy",
			Step: running,
			Message: fmt.Sprintf(
				"Předchozí požadavek na čtečku ještě běží (krok: %s). Nové čtení (krok: %s) se nespustí, dokud ho Windows nedokončí.",
				StepLabel(running),
				StepLabel(step),
			),
		}
	}
	g.active = true
	g.step = step
	g.mu.Unlock()

	done := make(chan callResult, 1)
	var delivered atomic.Bool
	go func() {
		res := callResult{}
		func() {
			defer func() {
				if recover() != nil {
					res.err = &Error{Code: "protocol", Step: step, Message: "Požadavek na čtečku se neočekávaně přerušil."}
				}
			}()
			res.b, res.err = fn()
		}()
		g.mu.Lock()
		g.active = false
		g.step = ""
		g.mu.Unlock()
		if !delivered.CompareAndSwap(false, true) {
			logLate(step, res)
			return
		}
		done <- res
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case res := <-done:
		return res.b, annotate(step, res.err)
	case <-timer.C:
		if delivered.CompareAndSwap(false, true) {
			log.Printf("PC/SC krok=%s: časový limit, volání Windows může ještě běžet", step)
			return nil, &Error{
				Code: "timeout",
				Step: step,
				Message: fmt.Sprintf(
					"Časový limit vypršel při kroku %s. Karta neodpověděla a stažení není dokončené. Pokud Windows požadavek ještě provádí, další čtení se nespustí.",
					StepLabel(step),
				),
			}
		}
		res := <-done
		return res.b, annotate(step, res.err)
	}
}

func logLate(step string, res callResult) {
	if res.err != nil {
		log.Printf("PC/SC krok=%s: volání Windows skončilo až po časovém limitu, kod=%s", step, ErrorCode(res.err))
		return
	}
	if len(res.b) >= 2 {
		log.Printf(
			"PC/SC krok=%s: volání Windows skončilo až po časovém limitu, SW %02X%02X",
			step,
			res.b[len(res.b)-2],
			res.b[len(res.b)-1],
		)
		return
	}
	log.Printf("PC/SC krok=%s: volání Windows skončilo až po časovém limitu", step)
}

func annotate(step string, err error) error {
	if err == nil {
		return nil
	}
	var pcscErr *Error
	if errors.As(err, &pcscErr) {
		if pcscErr.Step == "" {
			pcscErr.Step = step
		}
		return pcscErr
	}
	return &Error{Code: "protocol", Step: step, Message: err.Error()}
}
