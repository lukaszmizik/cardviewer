package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"

	"tacho-viewer/ddd-http/parse"
	"tacho-viewer/ddd-http/pcsc"
)

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /parse-card", handleParseCard)
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/pcsc/open", withCORS(handlePcscOpen))
	mux.HandleFunc("/pcsc/transmit", withCORS(handlePcscTransmit))
	mux.HandleFunc("/pcsc/close", withCORS(handlePcscClose))

	addr := "127.0.0.1:8787"
	log.Printf("dddparser HTTP naslouchá na http://%s", addr)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatal(err)
	}
}

func cors(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Pcsc-Step")
}

func withCORS(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next(w, r)
	}
}

func pcscStep(r *http.Request, fallback string) string {
	step := pcsc.NormalizeStep(r.Header.Get("X-Pcsc-Step"))
	if step == "" || step == "neznamy" {
		return fallback
	}
	return step
}

func writePcscError(w http.ResponseWriter, err error) {
	code := pcsc.ErrorCode(err)
	message := "Požadavek na čtečku selhal."
	step := ""
	pcscCode := ""
	var pcscErr *pcsc.Error
	if errors.As(err, &pcscErr) {
		if pcscErr.Message != "" {
			message = pcscErr.Message
		}
		step = pcscErr.Step
		pcscCode = pcscErr.Pcsc
	}
	status := pcsc.HTTPStatus(err)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	payload := map[string]string{"error": code, "message": message}
	if step != "" {
		payload["step"] = step
	}
	if pcscCode != "" {
		payload["pcsc"] = pcscCode
	}
	_ = json.NewEncoder(w).Encode(payload)
	log.Printf("PC/SC chyba krok=%s kod=%s http=%d pcsc=%s", step, code, status, pcscCode)
}

func handlePcscOpen(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST", http.StatusMethodNotAllowed)
		return
	}
	step := pcscStep(r, "open")
	if err := pcsc.Open(step); err != nil {
		writePcscError(w, err)
		return
	}
	log.Printf("PC/SC open krok=%s: spojení se čtečkou navázáno", step)
	w.WriteHeader(http.StatusNoContent)
}

func handlePcscTransmit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST", http.StatusMethodNotAllowed)
		return
	}
	step := pcscStep(r, "transmit")
	apdu, err := io.ReadAll(io.LimitReader(r.Body, 1<<16))
	if err != nil || len(apdu) == 0 {
		http.Error(w, "prázdný APDU", http.StatusBadRequest)
		return
	}
	response, err := pcsc.Transmit(step, apdu)
	if err != nil {
		writePcscError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	_, _ = w.Write(response)
}

func handlePcscClose(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST", http.StatusMethodNotAllowed)
		return
	}
	step := pcscStep(r, "close")
	if err := pcsc.Close(step); err != nil {
		writePcscError(w, err)
		return
	}
	log.Printf("PC/SC close krok=%s: spojení uvolněno", step)
	w.WriteHeader(http.StatusNoContent)
}

func handleParseCard(w http.ResponseWriter, r *http.Request) {
	data, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "nelze přečíst tělo požadavku", http.StatusBadRequest)
		return
	}
	if len(data) == 0 {
		http.Error(w, "prázdný soubor", http.StatusBadRequest)
		return
	}

	card, err := parse.Card(data)
	if err != nil {
		http.Error(w, err.Error(), http.StatusUnprocessableEntity)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(card); err != nil {
		http.Error(w, "nelze zapsat JSON", http.StatusInternalServerError)
	}
}
