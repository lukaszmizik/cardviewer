package pcsc

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestNormalizeStepAndStatus(t *testing.T) {
	if NormalizeStep("select-gen2") != "select-gen2" {
		t.Fatal("platný krok se nemá přepsat")
	}
	if NormalizeStep("SELECT") != "neznamy" || NormalizeStep(strings.Repeat("a", 41)) != "neznamy" {
		t.Fatal("neplatný krok se nemá propsat do diagnostiky")
	}
	if HTTPStatus(&Error{Code: "timeout"}) != 504 {
		t.Fatal("timeout má být HTTP 504")
	}
	if HTTPStatus(&Error{Code: "busy"}) != 409 {
		t.Fatal("obsazená čtečka má být HTTP 409")
	}
	if HTTPStatus(&Error{Code: "protocol", Pcsc: "0x80100016"}) != 502 {
		t.Fatal("chyba přenosu má být HTTP 502")
	}
}

func TestBusyWhileTransmitRuns(t *testing.T) {
	var gate callGate
	started := make(chan struct{})
	release := make(chan struct{})
	go func() {
		_, _ = gate.Run("select-gen2", time.Second, func() ([]byte, error) {
			close(started)
			<-release
			return []byte{0x90, 0x00}, nil
		})
	}()
	<-started

	_, err := gate.Run("open", time.Second, func() ([]byte, error) {
		t.Error("druhá relace se spustila přes blokovaný přenos")
		return nil, nil
	})
	var pcscErr *Error
	if !errors.As(err, &pcscErr) || pcscErr.Code != "busy" || pcscErr.Step != "select-gen2" {
		t.Fatalf("očekáván busy na select-gen2, je %v", err)
	}
	if strings.Contains(err.Error(), "9000") {
		t.Fatal("stav obsazení nesmí vypsat odpověď karty")
	}
	close(release)
}

func TestTimeoutDoesNotStartAnotherSession(t *testing.T) {
	var gate callGate
	started := make(chan struct{})
	release := make(chan struct{})
	var mu sync.Mutex
	entered := 0
	first := make(chan error, 1)

	go func() {
		_, err := gate.Run("select-gen2", 30*time.Millisecond, func() ([]byte, error) {
			mu.Lock()
			entered++
			mu.Unlock()
			close(started)
			<-release
			return []byte{0x6A, 0x82}, nil
		})
		first <- err
	}()
	<-started

	_, err := gate.Run("close", time.Second, func() ([]byte, error) {
		t.Error("zavření spojení se spustilo přes blokovaný přenos")
		return nil, nil
	})
	var busy *Error
	if !errors.As(err, &busy) || busy.Code != "busy" {
		t.Fatalf("zavření během přenosu má být busy, je %v", err)
	}

	select {
	case err := <-first:
		var timedOut *Error
		if !errors.As(err, &timedOut) || timedOut.Code != "timeout" || timedOut.Step != "select-gen2" {
			t.Fatalf("očekáván timeout výběru, je %v", err)
		}
		if strings.Contains(err.Error(), "6A82") || strings.Contains(err.Error(), "1. generace") {
			t.Fatal("timeout se nesmí tvářit jako chybějící aplikace ani jako hotové stažení")
		}
		if !strings.Contains(err.Error(), "není dokončené") {
			t.Fatal("timeout má říct, že stažení není dokončené")
		}
	case <-time.After(time.Second):
		t.Fatal("časový limit se nevrátil")
	}

	close(release)

	deadline := time.Now().Add(time.Second)
	var last error
	for time.Now().Before(deadline) {
		_, last = gate.Run("open", time.Second, func() ([]byte, error) {
			mu.Lock()
			entered++
			mu.Unlock()
			return []byte{0x90, 0x00}, nil
		})
		if last == nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if last != nil {
		t.Fatalf("po dokončení původního volání má jít čtení zopakovat: %v", last)
	}
	mu.Lock()
	defer mu.Unlock()
	if entered != 2 {
		t.Fatalf("původní operace a jedno opakování, vstupů je %d", entered)
	}
}
