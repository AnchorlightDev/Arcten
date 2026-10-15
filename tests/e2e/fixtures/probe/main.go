package main

import (
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"syscall"
)

// Tiny HTTP server used as a Lodestar test workload.
func main() {
	srv := &http.Server{Addr: ":8080", Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "lodestar-probe ok\n")
	})}
	go srv.ListenAndServe()
	c := make(chan os.Signal, 1)
	signal.Notify(c, syscall.SIGTERM, syscall.SIGINT)
	<-c
	srv.Close()
}
