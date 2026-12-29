// Command probe is the only program the benchmark installs in a sandbox. It is static and has no
// dependencies, so results do not depend on the interpreters an image ships with.
//
//	probe info                                         system facts as JSON
//	probe time -- <sh command>                         run it, then report in-sandbox time on stderr
//	probe survive start -dir D -mem-mb N [-port P]     start the survival daemon
//	probe survive check -dir D [-net host:port]        check what survived, as JSON
//	probe listen MARK                                  leave a process that answers MARK on every address, as JSON
//	probe ask TOKEN ADDR...                            which addresses answer yaasb-mark-TOKEN, as JSON
//	probe agent -vsock PORT                             serve exec and files to the host of a microVM
package main

import (
	"bufio"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

const version = "3"

func main() {
	if len(os.Args) < 2 {
		fail(errors.New("usage: probe info|time|survive|listen|ask|agent"))
	}
	switch os.Args[1] {
	case "info":
		emit(info())
	case "time":
		timeCmd(os.Args[2:])
	case "agent":
		agent(os.Args[2:])
	case "survive":
		survive(os.Args[2:])
	case "listen":
		listen(os.Args[2:])
	case "ask":
		ask(os.Args[2:])
	default:
		fail(fmt.Errorf("unknown command %q", os.Args[1]))
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "probe:", err)
	os.Exit(125)
}

func emit(v any) {
	if err := json.NewEncoder(os.Stdout).Encode(v); err != nil {
		fail(err)
	}
}

func read(p string) *string {
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	s := strings.TrimSpace(string(b))
	return &s
}

func field(p, key string) *string {
	s := read(p)
	if s == nil {
		return nil
	}
	for _, l := range strings.Split(*s, "\n") {
		k, v, ok := strings.Cut(l, ":")
		if ok && strings.TrimSpace(k) == key {
			v = strings.TrimSpace(v)
			return &v
		}
	}
	return nil
}

// info reports null for anything it cannot read. It never guesses.
func info() map[string]any {
	m := map[string]any{
		"probe_version": version, "arch": runtime.GOARCH, "visible_cpus": runtime.NumCPU(),
		"cpu_model": field("/proc/cpuinfo", "model name"), "kernel": read("/proc/sys/kernel/osrelease"),
		"mem_total_kib": nil, "cgroup_cpu_max": read("/sys/fs/cgroup/cpu.max"),
		"cgroup_mem_max": read("/sys/fs/cgroup/memory.max"), "cpu_used_ms": cpuUsedMs(), "disk_total_bytes": nil,
	}
	if s := field("/proc/meminfo", "MemTotal"); s != nil {
		if n, err := strconv.ParseInt(strings.Fields(*s)[0], 10, 64); err == nil {
			m["mem_total_kib"] = n
		}
	}
	if q, p := read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"), read("/sys/fs/cgroup/cpu/cpu.cfs_period_us"); q != nil && p != nil && m["cgroup_cpu_max"].(*string) == nil {
		s := *q + " " + *p
		m["cgroup_cpu_max"] = &s
	}
	if b := read("/etc/os-release"); b != nil {
		for _, l := range strings.Split(*b, "\n") {
			if v, ok := strings.CutPrefix(l, "PRETTY_NAME="); ok {
				m["os"] = strings.Trim(v, `"`)
			}
		}
	}
	var st syscall.Statfs_t
	wd, _ := os.Getwd()
	if syscall.Statfs(wd, &st) == nil {
		m["disk_total_bytes"] = st.Blocks * uint64(st.Bsize)
	}
	hardware(m, wd)
	return m
}

// hardware adds what the guest shows of the machine under it. Many hosts mask the CPU name, so the
// family, model and stepping numbers are kept too. Guests are not shown the memory type or the real drive.
func hardware(m map[string]any, wd string) {
	for k, f := range map[string]string{"cpu_vendor": "vendor_id", "cpu_family": "cpu family", "cpu_model_id": "model", "cpu_stepping": "stepping", "cpu_mhz": "cpu MHz", "cpu_cache": "cache size"} {
		m[k] = field("/proc/cpuinfo", f)
	}
	// These tell CPU generations apart when the name is masked.
	features := []string{}
	if s := field("/proc/cpuinfo", "flags"); s != nil {
		for _, f := range strings.Fields(*s) {
			switch f {
			case "avx2", "avx512f", "avx512_bf16", "avx512_vp2intersect", "avx_vnni", "amx_tile", "sha_ni":
				features = append(features, f)
			}
		}
	}
	m["cpu_features"] = features
	m["swap_total"] = field("/proc/meminfo", "SwapTotal")
	m["machine_vendor"], m["machine_product"] = read("/sys/class/dmi/id/sys_vendor"), read("/sys/class/dmi/id/product_name")
	m["disk_fs"] = nil
	if s := read("/proc/self/mounts"); s != nil {
		best := ""
		for _, l := range strings.Split(*s, "\n") {
			f := strings.Fields(l)
			// A later mount on the same path hides the earlier one.
			if len(f) > 2 && len(f[1]) >= len(best) && (f[1] == "/" || wd == f[1] || strings.HasPrefix(wd, f[1]+"/")) {
				best, m["disk_fs"] = f[1], f[2]
			}
		}
	}
	disks := []map[string]any{}
	dirs, _ := filepath.Glob("/sys/block/*")
	for _, d := range dirs {
		n := filepath.Base(d)
		if strings.HasPrefix(n, "loop") || strings.HasPrefix(n, "ram") || strings.HasPrefix(n, "zram") {
			continue
		}
		// size is in 512-byte sectors. rotational is often a virtual disk's default, not the real drive.
		disks = append(disks, map[string]any{"name": n, "sectors": read(d + "/size"), "model": read(d + "/device/model"), "rotational": read(d + "/queue/rotational")})
	}
	m["block_devices"] = disks
}

// cpuUsedMs is CPU time used by this cgroup, or by the whole guest when there is no cgroup.
func cpuUsedMs() any {
	if s := read("/sys/fs/cgroup/cpu.stat"); s != nil {
		for _, l := range strings.Split(*s, "\n") {
			if v, ok := strings.CutPrefix(l, "usage_usec "); ok {
				if n, err := strconv.ParseInt(v, 10, 64); err == nil {
					return n / 1000
				}
			}
		}
	}
	if s := read("/proc/stat"); s != nil {
		f := strings.Fields(strings.SplitN(*s, "\n", 2)[0])
		if len(f) >= 8 && f[0] == "cpu" {
			var busy int64
			for i, v := range f[1:8] {
				n, _ := strconv.ParseInt(v, 10, 64)
				if i != 3 && i != 4 { // skip idle and iowait
					busy += n
				}
			}
			if busy > 0 {
				return busy * 10
			}
		}
	}
	return nil
}

func timeCmd(args []string) {
	if len(args) < 2 || args[0] != "--" {
		fail(errors.New("usage: probe time -- <sh command>"))
	}
	c := exec.Command("sh", "-c", strings.Join(args[1:], " "))
	c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
	t0 := time.Now()
	err := c.Run()
	ms := float64(time.Since(t0).Microseconds()) / 1000
	code := 0
	if err != nil {
		var ee *exec.ExitError
		if !errors.As(err, &ee) {
			fail(err)
		}
		code = ee.ExitCode()
		if code < 0 {
			code = 137
		}
	}
	fmt.Fprintf(os.Stderr, "\n@@yaasb {\"inner_ms\":%.3f,\"exit\":%d}\n", ms, code)
	os.Exit(code)
}

type state struct {
	Pid       int    `json:"pid"`
	StartTick string `json:"start_tick"`
	MemHash   string `json:"mem_hash"`
	FileHash  string `json:"file_hash"`
	Counter   uint64 `json:"counter"`
	Port      int    `json:"port"`
	MemMB     int    `json:"mem_mb"`
}

// startTick is field 22 of /proc/pid/stat. PIDs are reused; PID plus start time is not.
func startTick(pid int) string {
	s := read(fmt.Sprintf("/proc/%d/stat", pid))
	if s == nil {
		return ""
	}
	f := strings.Fields((*s)[strings.LastIndex(*s, ")")+1:])
	// A killed process whose parent never reaped it still has a /proc entry. It did not survive.
	if len(f) < 20 || f[0] == "Z" || f[0] == "X" {
		return ""
	}
	return f[19]
}

func hash(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func survive(args []string) {
	if len(args) < 1 {
		fail(errors.New("usage: probe survive start|check|daemon"))
	}
	fs := flag.NewFlagSet("survive", flag.ExitOnError)
	dir := fs.String("dir", "", "state directory")
	memMB := fs.Int("mem-mb", 16, "random data to hold in RAM")
	port := fs.Int("port", 0, "local port, 0 picks one")
	netAddr := fs.String("net", "", "host:port to dial to prove outbound network works")
	_ = fs.Parse(args[1:])
	if *dir == "" {
		fail(errors.New("-dir is required"))
	}
	sf := filepath.Join(*dir, "state.json")
	switch args[0] {
	case "start":
		if err := os.MkdirAll(*dir, 0o755); err != nil {
			fail(err)
		}
		_ = os.Remove(sf)
		self, _ := os.Executable()
		c := exec.Command(self, "survive", "daemon", "-dir", *dir, "-mem-mb", strconv.Itoa(*memMB), "-port", strconv.Itoa(*port))
		c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := c.Start(); err != nil {
			fail(err)
		}
		_ = c.Process.Release()
		for t0 := time.Now(); time.Since(t0) < 120*time.Second; time.Sleep(20 * time.Millisecond) {
			if s := read(sf); s != nil {
				fmt.Println(*s)
				return
			}
		}
		fail(errors.New("daemon did not start in 120 s"))
	case "daemon":
		daemon(*dir, sf, *memMB, *port)
	case "check":
		emit(check(*dir, sf, *netAddr))
	default:
		fail(fmt.Errorf("unknown survive command %q", args[0]))
	}
}

func daemon(dir, sf string, memMB, port int) {
	signal.Ignore(syscall.SIGHUP)
	mem := make([]byte, memMB<<20)
	if _, err := rand.Read(mem); err != nil {
		fail(err)
	}
	file := make([]byte, 4<<20)
	if _, err := rand.Read(file); err != nil {
		fail(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "data.bin"), file, 0o644); err != nil {
		fail(err)
	}
	var n atomic.Uint64
	go func() {
		for range time.Tick(10 * time.Millisecond) {
			n.Add(1)
		}
	}()
	l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		fail(err)
	}
	pid := os.Getpid()
	st := state{Pid: pid, StartTick: startTick(pid), MemHash: hash(mem), FileHash: hash(file), Port: l.Addr().(*net.TCPAddr).Port, MemMB: memMB}
	// Keep the counter on disk too, so a restarted copy cannot pass as the original.
	time.Sleep(30 * time.Millisecond)
	st.Counter = n.Load()
	b, _ := json.Marshal(st)
	tmp := sf + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		fail(err)
	}
	if err := os.Rename(tmp, sf); err != nil {
		fail(err)
	}
	for {
		c, err := l.Accept()
		if err != nil {
			fail(err)
		}
		go serve(c, mem, &n)
	}
}

// serve answers one line: "counter" gives the counter, "hash" re-reads all held memory.
func serve(c net.Conn, mem []byte, n *atomic.Uint64) {
	defer c.Close()
	q, _ := bufio.NewReader(c).ReadString('\n')
	switch strings.TrimSpace(q) {
	case "counter":
		fmt.Fprint(c, n.Load())
	case "hash":
		t0 := time.Now()
		h := hash(mem)
		_ = json.NewEncoder(c).Encode(map[string]any{"hash": h, "read_ms": float64(time.Since(t0).Microseconds()) / 1000})
	}
}

func get(port int, q string, timeout time.Duration) ([]byte, error) {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), timeout)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(timeout))
	fmt.Fprintln(c, q)
	b, err := io.ReadAll(c)
	if err == nil && len(b) == 0 {
		err = errors.New("empty answer")
	}
	return b, err
}

// check reports each property on its own. nil means "not checked", never "passed".
func check(dir, sf, netAddr string) map[string]any {
	out := map[string]any{"files_intact": false, "same_process": false, "memory_intact": false, "counter_increasing": false, "server_answers": false, "outbound_network": nil, "memory_read_ms": nil}
	if netAddr != "" {
		c, err := net.DialTimeout("tcp", netAddr, 5*time.Second)
		out["outbound_network"] = err == nil
		if err == nil {
			c.Close()
		}
	}
	s := read(sf)
	if s == nil {
		return out
	}
	var st state
	if json.Unmarshal([]byte(*s), &st) != nil {
		return out
	}
	if b, err := os.ReadFile(filepath.Join(dir, "data.bin")); err == nil {
		out["files_intact"] = hash(b) == st.FileHash
	}
	t := startTick(st.Pid)
	out["same_process"] = t != "" && t == st.StartTick
	c1, err := get(st.Port, "counter", 5*time.Second)
	if err != nil {
		return out
	}
	out["server_answers"] = true
	time.Sleep(200 * time.Millisecond)
	c2, _ := get(st.Port, "counter", 5*time.Second)
	a, e1 := strconv.ParseUint(string(c1), 10, 64)
	b, e2 := strconv.ParseUint(string(c2), 10, 64)
	out["counter_increasing"] = e1 == nil && e2 == nil && b > a && a >= st.Counter
	if h, err := get(st.Port, "hash", 10*time.Minute); err == nil {
		var r struct {
			Hash   string  `json:"hash"`
			ReadMs float64 `json:"read_ms"`
		}
		if json.Unmarshal(h, &r) == nil {
			out["memory_intact"] = r.Hash == st.MemHash
			out["memory_read_ms"] = r.ReadMs
		}
	}
	return out
}

// listen starts a copy of itself that outlives the command. MARK is in its arguments, so a process list shows it.
func listen(args []string) {
	if len(args) == 1 {
		self, _ := os.Executable()
		c := exec.Command(self, "listen", args[0], "daemon")
		c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		out, err := c.StdoutPipe()
		if err != nil {
			fail(err)
		}
		if err := c.Start(); err != nil {
			fail(err)
		}
		line, err := bufio.NewReader(out).ReadString('\n')
		if err != nil {
			fail(fmt.Errorf("listener did not start: %w", err))
		}
		fmt.Print(line)
		return
	}
	if len(args) != 2 || args[1] != "daemon" {
		fail(errors.New("usage: probe listen MARK"))
	}
	signal.Ignore(syscall.SIGHUP)
	l, err := net.Listen("tcp", ":0")
	if err != nil {
		fail(err)
	}
	ifs, err := net.InterfaceAddrs()
	if err != nil {
		fail(err)
	}
	port := strconv.Itoa(l.Addr().(*net.TCPAddr).Port)
	addrs := []string{}
	for _, a := range ifs {
		n, ok := a.(*net.IPNet)
		// An IPv6 link-local address means nothing without the name of the local interface.
		if ok && (n.IP.To4() != nil || !n.IP.IsLinkLocalUnicast()) {
			addrs = append(addrs, net.JoinHostPort(n.IP.String(), port))
		}
	}
	emit(addrs)
	for {
		c, err := l.Accept()
		if err != nil {
			fail(err)
		}
		fmt.Fprint(c, args[0])
		c.Close()
	}
}

// ask needs the right answer, because some networks accept every connection. It takes the bare token, so
// that its own arguments never look like the mark.
func ask(args []string) {
	if len(args) < 1 {
		fail(errors.New("usage: probe ask TOKEN ADDR..."))
	}
	out := []string{}
	for _, a := range args[1:] {
		c, err := net.DialTimeout("tcp", a, 3*time.Second)
		if err != nil {
			continue
		}
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		b, _ := io.ReadAll(io.LimitReader(c, 256))
		c.Close()
		if string(b) == "yaasb-mark-"+args[0] {
			out = append(out, a)
		}
	}
	emit(out)
}
