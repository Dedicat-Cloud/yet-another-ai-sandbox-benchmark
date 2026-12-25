package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"
)

// The agent runs commands and moves files inside a self-hosted microVM. It is the counterpart of a hosted
// provider's exec and file API. It trusts its caller completely, so it listens on vsock, which only the
// host can reach, or on a unix socket in tests. It never listens on a network.
//
// One request per connection: a JSON line, then for "put" the raw bytes.

type request struct {
	Op        string            `json:"op"`
	Cmd       string            `json:"cmd"`
	Cwd       string            `json:"cwd"`
	Env       map[string]string `json:"env"`
	TimeoutMs int64             `json:"timeout_ms"`
	Path      string            `json:"path"`
	Size      int64             `json:"size"`
}

type response struct {
	Ok       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	Exit     int    `json:"exit"`
	TimedOut bool   `json:"timed_out,omitempty"`
	Stdout   string `json:"stdout,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	Size     int64  `json:"size,omitempty"`
}

func agent(args []string) {
	fs := flag.NewFlagSet("agent", flag.ExitOnError)
	port := fs.Uint("vsock", 0, "vsock port to listen on")
	unix := fs.String("unix", "", "unix socket to listen on, for tests")
	_ = fs.Parse(args)
	switch {
	case *unix != "":
		l, err := net.Listen("unix", *unix)
		if err != nil {
			fail(err)
		}
		for {
			c, err := l.Accept()
			if err != nil {
				fail(err)
			}
			go handle(c)
		}
	case *port != 0:
		fail(serveVsock(uint32(*port)))
	default:
		fail(errors.New("agent needs -vsock or -unix"))
	}
}

// sockaddrVM is struct sockaddr_vm from linux/vm_sockets.h. The standard library has no vsock support.
type sockaddrVM struct {
	family    uint16
	reserved1 uint16
	port      uint32
	cid       uint32
	flags     uint8
	zero      [3]uint8
}

const (
	afVsock  = 40
	cidAny   = 0xffffffff
	sizeofVM = unsafe.Sizeof(sockaddrVM{})
)

func serveVsock(port uint32) error {
	fd, err := syscall.Socket(afVsock, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("vsock socket: %w", err)
	}
	sa := sockaddrVM{family: afVsock, port: port, cid: cidAny}
	if _, _, e := syscall.Syscall(syscall.SYS_BIND, uintptr(fd), uintptr(unsafe.Pointer(&sa)), sizeofVM); e != 0 {
		return fmt.Errorf("vsock bind: %w", e)
	}
	if err := syscall.Listen(fd, 128); err != nil {
		return fmt.Errorf("vsock listen: %w", err)
	}
	for {
		c, _, e := syscall.Syscall6(syscall.SYS_ACCEPT4, uintptr(fd), 0, 0, syscall.SOCK_CLOEXEC, 0, 0)
		if e == syscall.EINTR || e == syscall.ECONNABORTED {
			continue
		}
		if e != 0 {
			return fmt.Errorf("vsock accept: %w", e)
		}
		go handle(os.NewFile(c, "vsock"))
	}
}

func handle(c io.ReadWriteCloser) {
	defer c.Close()
	r := bufio.NewReaderSize(c, 1<<16)
	line, err := r.ReadBytes('\n')
	if err != nil {
		return
	}
	var q request
	if err := json.Unmarshal(line, &q); err != nil {
		reply(c, response{Error: err.Error()})
		return
	}
	switch q.Op {
	case "ping":
		reply(c, response{Ok: true})
	case "exec":
		reply(c, run(q))
	case "put":
		if err := put(q, r); err != nil {
			reply(c, response{Error: err.Error()})
			return
		}
		reply(c, response{Ok: true, Size: q.Size})
	case "get":
		f, err := os.Open(q.Path)
		if err != nil {
			reply(c, response{Error: err.Error()})
			return
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil || !st.Mode().IsRegular() {
			reply(c, response{Error: "not a regular file"})
			return
		}
		reply(c, response{Ok: true, Size: st.Size()})
		_, _ = io.CopyN(c, f, st.Size())
	default:
		reply(c, response{Error: "unknown op " + q.Op})
	}
}

func reply(w io.Writer, r response) {
	b, _ := json.Marshal(r)
	_, _ = w.Write(append(b, '\n'))
}

func put(q request, r io.Reader) error {
	if err := os.MkdirAll(filepath.Dir(q.Path), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(q.Path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := io.CopyN(f, r, q.Size); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

func run(q request) response {
	c := exec.Command("sh", "-c", q.Cmd)
	c.Dir = q.Cwd
	c.Env = os.Environ()
	for k, v := range q.Env {
		c.Env = append(c.Env, k+"="+v)
	}
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var out, errOut bytes.Buffer
	c.Stdout, c.Stderr = &out, &errOut
	// A background process may keep the pipes open. Do not wait for it.
	c.WaitDelay = 50 * time.Millisecond
	if err := c.Start(); err != nil {
		return response{Error: err.Error()}
	}
	timedOut := false
	t := time.AfterFunc(time.Duration(q.TimeoutMs)*time.Millisecond, func() {
		timedOut = true
		_ = syscall.Kill(-c.Process.Pid, syscall.SIGKILL)
	})
	err := c.Wait()
	t.Stop()
	exit := c.ProcessState.ExitCode()
	if exit < 0 {
		exit = 137
	}
	var ee *exec.ExitError
	if err != nil && !errors.As(err, &ee) && !errors.Is(err, exec.ErrWaitDelay) {
		return response{Error: err.Error()}
	}
	e := base64.StdEncoding.EncodeToString
	return response{Ok: true, Exit: exit, TimedOut: timedOut, Stdout: e(out.Bytes()), Stderr: e(errOut.Bytes())}
}
