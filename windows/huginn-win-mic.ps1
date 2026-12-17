param(
    [switch]$List,
    [switch]$Serve,
    [int]$Capture = -1,
    [string]$CapturePriority = ""
)

$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$csharp = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class HuginnWinMic : IDisposable {
    private const uint CALLBACK_FUNCTION = 0x00030000;
    private const uint WIM_DATA = 0x3C0;
    private const int SAMPLE_RATE = 16000;
    private const int CHANNELS = 1;
    private const int BITS = 16;
    private const int CHUNK_BYTES = 3200; // 100 ms of 16 kHz mono int16
    private const int NUM_BUFFERS = 8;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WAVEINCAPS {
        public ushort wMid;
        public ushort wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szPname;
        public uint dwFormats;
        public ushort wChannels;
        public ushort wReserved1;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct WAVEFORMATEX {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WAVEHDR {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    private delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    private static extern uint waveInGetNumDevs();

    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    private static extern uint waveInGetDevCaps(IntPtr uDeviceID, out WAVEINCAPS lpCaps, uint uSize);

    [DllImport("winmm.dll")]
    private static extern uint waveInOpen(out IntPtr lphWaveIn, uint uDeviceID, ref WAVEFORMATEX lpFormat, WaveInProc dwCallback, IntPtr dwInstance, uint dwFlags);

    [DllImport("winmm.dll")]
    private static extern uint waveInPrepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

    [DllImport("winmm.dll")]
    private static extern uint waveInUnprepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

    [DllImport("winmm.dll")]
    private static extern uint waveInAddBuffer(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

    [DllImport("winmm.dll")]
    private static extern uint waveInStart(IntPtr hWaveIn);

    [DllImport("winmm.dll")]
    private static extern uint waveInStop(IntPtr hWaveIn);

    [DllImport("winmm.dll")]
    private static extern uint waveInReset(IntPtr hWaveIn);

    [DllImport("winmm.dll")]
    private static extern uint waveInClose(IntPtr hWaveIn);

    public sealed class DeviceInfo {
        public int Id;
        public string Name;
    }

    private readonly object _stateLock = new object();
    private readonly object _earLock = new object();
    private readonly object _outLock = new object();
    private readonly object _errLock = new object();
    private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);
    private StreamWriter _utf8Out;
    private StreamWriter _utf8Err;
    private IntPtr _hWaveIn = IntPtr.Zero;
    private WaveInProc _callback;
    private byte[][] _buffers;
    private GCHandle[] _bufHandles;
    private IntPtr[] _hdrPtrs;
    private BlockingCollection<int> _readyQueue;
    private Thread _writerThread;
    private volatile bool _recording;
    private Stream _stdout;
    private ManualResetEventSlim _pcmOutReady;
    private Process _earProc;
    private volatile bool _earStopping;

    public static List<DeviceInfo> ListDevices() {
        var list = new List<DeviceInfo>();
        uint count = waveInGetNumDevs();
        uint size = (uint)Marshal.SizeOf(typeof(WAVEINCAPS));
        for (uint i = 0; i < count; i++) {
            WAVEINCAPS caps;
            if (waveInGetDevCaps((IntPtr)i, out caps, size) == 0) {
                string name = (caps.szPname ?? "").Trim();
                if (name.Length == 0) name = "Microphone " + i;
                list.Add(new DeviceInfo { Id = (int)i, Name = name });
            }
        }
        return list;
    }

    public static List<DeviceInfo> OrderByPriority(List<DeviceInfo> devices, string priorityCsv) {
        var ordered = new List<DeviceInfo>();
        if (devices == null || devices.Count == 0) return ordered;
        var seen = new HashSet<int>();
        if (!string.IsNullOrWhiteSpace(priorityCsv)) {
            string[] tokens = priorityCsv.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string raw in tokens) {
                string needle = raw.Trim();
                if (needle.Length == 0) continue;
                foreach (var d in devices) {
                    if (!seen.Contains(d.Id) && d.Name.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) {
                        ordered.Add(d);
                        seen.Add(d.Id);
                    }
                }
            }
        }
        foreach (var d in devices) {
            if (!seen.Contains(d.Id)) {
                ordered.Add(d);
                seen.Add(d.Id);
            }
        }
        return ordered;
    }

    public static DeviceInfo PickByPriority(List<DeviceInfo> devices, string priorityCsv) {
        var ordered = OrderByPriority(devices, priorityCsv);
        return ordered.Count > 0 ? ordered[0] : null;
    }

    public DeviceInfo StartCaptureByPriority(string priorityCsv) {
        return StartCaptureByPriority(priorityCsv, false);
    }

    public DeviceInfo StartCaptureByPriority(string priorityCsv, bool deferOutput) {
        var devices = ListDevices();
        var candidates = OrderByPriority(devices, priorityCsv);
        if (candidates.Count == 0) throw new InvalidOperationException("No Windows recording devices found");
        Exception lastEx = null;
        foreach (var cand in candidates) {
            try {
                string opened = StartCapture(cand.Id, deferOutput);
                return new DeviceInfo { Id = cand.Id, Name = opened };
            } catch (Exception ex) {
                lastEx = ex;
            }
        }
        throw lastEx ?? new InvalidOperationException("No Windows recording device could be opened");
    }

    private static string JsonEscape(string s) {
        if (s == null) return "";
        var sb = new StringBuilder(s.Length + 8);
        foreach (char c in s) {
            switch (c) {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\r': sb.Append("\\r"); break;
                case '\n': sb.Append("\\n"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    private static string QuoteWinArg(string arg) {
        if (arg == null) return "\"\"";
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"', '\n', '\r' }) < 0) return arg;
        var sb = new StringBuilder();
        sb.Append('"');
        int bs = 0;
        foreach (char c in arg) {
            if (c == '\\') {
                bs++;
            } else if (c == '"') {
                sb.Append('\\', bs * 2 + 1);
                sb.Append('"');
                bs = 0;
            } else {
                if (bs > 0) {
                    sb.Append('\\', bs);
                    bs = 0;
                }
                sb.Append(c);
            }
        }
        if (bs > 0) sb.Append('\\', bs * 2);
        sb.Append('"');
        return sb.ToString();
    }

    public static string DevicesJson(List<DeviceInfo> devices) {
        var sb = new StringBuilder();
        sb.Append("[");
        for (int i = 0; i < devices.Count; i++) {
            if (i > 0) sb.Append(",");
            sb.Append("{\"id\":").Append(devices[i].Id)
              .Append(",\"name\":\"").Append(JsonEscape(devices[i].Name)).Append("\"}");
        }
        sb.Append("]");
        return sb.ToString();
    }

    private void EmitErr(string json) {
        lock (_errLock) {
            if (_utf8Err == null) {
                _utf8Err = new StreamWriter(Console.OpenStandardError(), Utf8NoBom) { AutoFlush = true };
            }
            _utf8Err.WriteLine(json);
        }
    }

    private void EmitOut(string line) {
        lock (_outLock) {
            if (_utf8Out == null) {
                _utf8Out = new StreamWriter(Console.OpenStandardOutput(), Utf8NoBom) { AutoFlush = true };
            }
            _utf8Out.WriteLine(line);
        }
    }

    public bool IsRecording { get { return _recording; } }

    public string StartCapture(int deviceId) {
        return StartCapture(deviceId, false);
    }

    public string StartCapture(int deviceId, bool deferOutput) {
        lock (_stateLock) {
            if (_recording) StopCaptureInternal();

            var devices = ListDevices();
            if (devices.Count == 0) throw new InvalidOperationException("No Windows recording devices found");
            uint targetId = (deviceId >= 0 && deviceId < devices.Count) ? (uint)deviceId : 0u;
            string deviceName = devices[(int)targetId].Name;

            var fmt = new WAVEFORMATEX {
                wFormatTag = 1,
                nChannels = CHANNELS,
                nSamplesPerSec = SAMPLE_RATE,
                wBitsPerSample = BITS,
                nBlockAlign = (ushort)(CHANNELS * BITS / 8),
                nAvgBytesPerSec = (uint)(SAMPLE_RATE * CHANNELS * BITS / 8),
                cbSize = 0
            };

            if (deferOutput) {
                _stdout = null;
                _pcmOutReady = new ManualResetEventSlim(false);
            } else {
                _stdout = Console.OpenStandardOutput();
                _pcmOutReady = new ManualResetEventSlim(true);
            }
            _readyQueue = new BlockingCollection<int>();
            _callback = OnWaveIn;

            IntPtr hwi;
            uint res = waveInOpen(out hwi, targetId, ref fmt, _callback, IntPtr.Zero, CALLBACK_FUNCTION);
            if (res != 0) {
                throw new InvalidOperationException("waveInOpen failed (code=" + res + ") for " + deviceName);
            }
            _hWaveIn = hwi;

            int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
            _buffers = new byte[NUM_BUFFERS][];
            _bufHandles = new GCHandle[NUM_BUFFERS];
            _hdrPtrs = new IntPtr[NUM_BUFFERS];

            try {
                for (int i = 0; i < NUM_BUFFERS; i++) {
                    _buffers[i] = new byte[CHUNK_BYTES];
                    _bufHandles[i] = GCHandle.Alloc(_buffers[i], GCHandleType.Pinned);
                    var hdr = new WAVEHDR {
                        lpData = _bufHandles[i].AddrOfPinnedObject(),
                        dwBufferLength = CHUNK_BYTES,
                        dwUser = (IntPtr)i
                    };
                    IntPtr ptr = Marshal.AllocHGlobal(hdrSize);
                    Marshal.StructureToPtr(hdr, ptr, false);
                    _hdrPtrs[i] = ptr;

                    res = waveInPrepareHeader(_hWaveIn, ptr, (uint)hdrSize);
                    if (res != 0) throw new InvalidOperationException("waveInPrepareHeader failed (code=" + res + ")");
                    res = waveInAddBuffer(_hWaveIn, ptr, (uint)hdrSize);
                    if (res != 0) throw new InvalidOperationException("waveInAddBuffer failed (code=" + res + ")");
                }

                _recording = true;
                _writerThread = new Thread(WriterLoop) { IsBackground = true, Name = "huginn-win-mic-writer" };
                _writerThread.Start();

                res = waveInStart(_hWaveIn);
                if (res != 0) throw new InvalidOperationException("waveInStart failed (code=" + res + ")");
            } catch {
                StopCaptureInternal();
                throw;
            }

            return deviceName;
        }
    }

    private void OnWaveIn(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2) {
        if (uMsg != WIM_DATA || dwParam1 == IntPtr.Zero) return;
        try {
            var hdr = (WAVEHDR)Marshal.PtrToStructure(dwParam1, typeof(WAVEHDR));
            int idx = hdr.dwUser.ToInt32();
            var q = _readyQueue;
            if (q != null && !q.IsAddingCompleted) {
                q.TryAdd(idx);
            }
        } catch {
            // Never throw across native WinMM callback boundary.
        }
    }

    private void WriterLoop() {
        uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
        var q = _readyQueue;
        var ready = _pcmOutReady;
        try {
            if (ready != null) ready.Wait();
            var stdout = _stdout;
            if (stdout == null) return;
            foreach (int idx in q.GetConsumingEnumerable()) {
                IntPtr ptr = _hdrPtrs[idx];
                var hdr = (WAVEHDR)Marshal.PtrToStructure(ptr, typeof(WAVEHDR));
                int bytes = (int)hdr.dwBytesRecorded;
                if (bytes > 0 && bytes <= _buffers[idx].Length) {
                    stdout.Write(_buffers[idx], 0, bytes);
                    stdout.Flush();
                }
                if (_recording && _hWaveIn != IntPtr.Zero) {
                    waveInAddBuffer(_hWaveIn, ptr, hdrSize);
                }
            }
        } catch {
            // Output stream closed or stopped.
        }
    }

    public void StopCapture() {
        lock (_stateLock) {
            StopCaptureInternal();
        }
    }

    private void StopCaptureInternal() {
        // Mark stopping so WriterLoop stops re-queuing buffers, then call waveInStop/waveInReset
        // BEFORE closing _readyQueue so WinMM returns the final in-progress partial buffer to
        // OnWaveIn -> WriterLoop -> output stream before capture tears down.
        _recording = false;
        if (_hWaveIn != IntPtr.Zero) {
            try { waveInStop(_hWaveIn); } catch { }
            try { waveInReset(_hWaveIn); } catch { }
            Thread.Sleep(60);
        }
        var ready = _pcmOutReady;
        if (ready != null && !ready.IsSet) {
            try { ready.Set(); } catch { }
        }
        var q = _readyQueue;
        if (q != null) {
            try { q.CompleteAdding(); } catch { }
        }
        if (_writerThread != null && _writerThread != Thread.CurrentThread) {
            try { _writerThread.Join(1000); } catch { }
            _writerThread = null;
        }
        if (_hWaveIn != IntPtr.Zero && _hdrPtrs != null) {
            uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
            for (int i = 0; i < _hdrPtrs.Length; i++) {
                if (_hdrPtrs[i] != IntPtr.Zero) {
                    try { waveInUnprepareHeader(_hWaveIn, _hdrPtrs[i], hdrSize); } catch { }
                    Marshal.FreeHGlobal(_hdrPtrs[i]);
                    _hdrPtrs[i] = IntPtr.Zero;
                }
            }
        }
        if (_bufHandles != null) {
            for (int i = 0; i < _bufHandles.Length; i++) {
                if (_bufHandles[i].IsAllocated) _bufHandles[i].Free();
            }
            _bufHandles = null;
        }
        if (_hWaveIn != IntPtr.Zero) {
            try { waveInClose(_hWaveIn); } catch { }
            _hWaveIn = IntPtr.Zero;
        }
        if (q != null) {
            try { q.Dispose(); } catch { }
            _readyQueue = null;
        }
        if (ready != null) {
            try { ready.Dispose(); } catch { }
            _pcmOutReady = null;
        }
        _stdout = null;
    }

    private void DictateStart(string payload) {
        lock (_earLock) {
            if (_earProc != null && !_earProc.HasExited) {
                EmitErr("{\"type\":\"error\",\"message\":\"Huginn is already listening\"}");
                return;
            }
        }

        // Tab-separated fields: priority, distro, python, earPath, url, apiKey, save
        string[] fields = (payload ?? "").Split('\t');
        string priorityCsv = fields.Length > 0 ? fields[0].Trim() : "";
        string distro = fields.Length > 1 ? fields[1].Trim() : "";
        string py = (fields.Length > 2 && fields[2].Trim().Length > 0) ? fields[2].Trim() : "python3";
        string earPath = fields.Length > 3 ? fields[3].Trim() : "";
        string url = fields.Length > 4 ? fields[4].Trim() : "";
        string apiKey = fields.Length > 5 ? fields[5].Trim() : "";
        string save = fields.Length > 6 ? fields[6].Trim() : "";

        DeviceInfo opened;
        try {
            opened = StartCaptureByPriority(priorityCsv, true);
        } catch (Exception ex) {
            EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(ex.Message) + "\"}");
            EmitErr("{\"type\":\"ear_exit\",\"code\":1,\"stderr\":\"" + JsonEscape(ex.Message) + "\"}");
            return;
        }

        var args = new List<string>();
        if (distro.Length > 0) {
            args.Add("-d");
            args.Add(distro);
        }
        args.Add("--exec");

        var envArgs = new List<string>();
        if (apiKey.Length > 0) envArgs.Add("HUGINN_API_KEY=" + apiKey);
        if (url.Length > 0) envArgs.Add("HUGINN_URL=" + url);
        if (save.Length > 0) envArgs.Add("HUGINN_SAVE=" + save);
        if (priorityCsv.Length > 0) envArgs.Add("HUGINN_MIC_PRIORITY=" + priorityCsv);
        if (envArgs.Count > 0) {
            args.Add("env");
            args.AddRange(envArgs);
        }

        args.Add(py);
        if (earPath.Length > 0) {
            args.Add(earPath);
        } else {
            args.Add("-c");
            args.Add("import os,sys; os.execvp(sys.executable, [sys.executable, os.path.expanduser('~/.local/share/huginn-voice/bin/huginn-ear.py'), *sys.argv[1:]])");
        }
        args.Add("--pcm-stdin");
        args.Add("--device");
        args.Add(opened.Name);
        if (priorityCsv.Length > 0) {
            args.Add("--priority");
            args.Add(priorityCsv);
        }

        var sb = new StringBuilder();
        for (int i = 0; i < args.Count; i++) {
            if (i > 0) sb.Append(' ');
            sb.Append(QuoteWinArg(args[i]));
        }

        Process proc;
        try {
            var psi = new ProcessStartInfo {
                FileName = "wsl.exe",
                Arguments = sb.ToString(),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Utf8NoBom,
                StandardErrorEncoding = Utf8NoBom
            };
            psi.EnvironmentVariables["WSL_UTF8"] = "1";
            proc = Process.Start(psi);
        } catch (Exception ex) {
            StopCapture();
            string msg = "could not start wsl.exe: " + ex.Message;
            EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(msg) + "\"}");
            EmitErr("{\"type\":\"ear_exit\",\"code\":1,\"stderr\":\"" + JsonEscape(msg) + "\"}");
            return;
        }

        lock (_earLock) {
            _earProc = proc;
            _earStopping = false;
        }

        _stdout = proc.StandardInput.BaseStream;
        var ready = _pcmOutReady;
        if (ready != null) ready.Set();

        EmitErr("{\"type\":\"started\",\"id\":" + opened.Id + ",\"name\":\"" + JsonEscape(opened.Name) + "\"}");

        var stderrBuf = new StringBuilder();
        var stdoutThread = new Thread(() => {
            try {
                string outLine;
                while ((outLine = proc.StandardOutput.ReadLine()) != null) {
                    if (outLine.Length > 0) EmitOut(outLine);
                }
            } catch { }
        }) { IsBackground = true, Name = "huginn-ear-stdout" };

        var stderrThread = new Thread(() => {
            try {
                char[] buf = new char[1024];
                int n;
                while ((n = proc.StandardError.Read(buf, 0, buf.Length)) > 0) {
                    lock (stderrBuf) {
                        stderrBuf.Append(buf, 0, n);
                        if (stderrBuf.Length > 2000) stderrBuf.Remove(0, stderrBuf.Length - 2000);
                    }
                }
            } catch { }
        }) { IsBackground = true, Name = "huginn-ear-stderr" };

        stdoutThread.Start();
        stderrThread.Start();

        var waiter = new Thread(() => {
            int code = 0;
            try {
                proc.WaitForExit();
                code = proc.ExitCode;
            } catch {
                code = 1;
            }
            if (!_earStopping) {
                StopCapture();
            }
            try { stdoutThread.Join(2000); } catch { }
            try { stderrThread.Join(500); } catch { }
            string errTail;
            lock (stderrBuf) { errTail = stderrBuf.ToString().Trim(); }
            lock (_earLock) {
                if (_earProc == proc) _earProc = null;
            }
            try { proc.Dispose(); } catch { }
            EmitErr("{\"type\":\"ear_exit\",\"code\":" + code + ",\"stderr\":\"" + JsonEscape(errTail) + "\"}");
        }) { IsBackground = true, Name = "huginn-ear-wait" };
        waiter.Start();
    }

    private void DictateStop() {
        Process proc;
        lock (_earLock) {
            _earStopping = true;
            proc = _earProc;
        }
        StopCapture();
        EmitErr("{\"type\":\"stopped\"}");
        if (proc != null) {
            try { proc.StandardInput.BaseStream.Flush(); } catch { }
            try { proc.StandardInput.Close(); } catch { }
            var watchdog = new Thread(() => {
                try {
                    if (!proc.WaitForExit(15000)) {
                        try { proc.Kill(); } catch { }
                    }
                } catch { }
            }) { IsBackground = true, Name = "huginn-ear-watchdog" };
            watchdog.Start();
        }
    }

    private void KillEar() {
        Process proc;
        lock (_earLock) {
            _earStopping = true;
            proc = _earProc;
            _earProc = null;
        }
        if (proc != null) {
            try { proc.StandardInput.Close(); } catch { }
            try { if (!proc.HasExited) proc.Kill(); } catch { }
        }
    }

    public void ServeLoop() {
        string lastJson = null;
        var done = new ManualResetEventSlim(false);
        EmitErr("{\"type\":\"ready\"}");

        Action pushDevices = () => {
            try {
                string cur = DevicesJson(ListDevices());
                if (cur != lastJson) {
                    lastJson = cur;
                    EmitErr("{\"type\":\"devices\",\"devices\":" + cur + "}");
                }
            } catch { }
        };

        pushDevices();

        var watcher = new Thread(() => {
            while (!done.Wait(2500)) {
                if (!_recording) pushDevices();
            }
        }) { IsBackground = true, Name = "huginn-win-mic-watch" };
        watcher.Start();

        try {
            string line;
            while ((line = Console.In.ReadLine()) != null) {
                string cmd = line.Trim();
                if (cmd.Length == 0) continue;
                if (cmd.Equals("QUIT", StringComparison.OrdinalIgnoreCase)) break;
                if (cmd.Equals("LIST", StringComparison.OrdinalIgnoreCase)) {
                    lastJson = DevicesJson(ListDevices());
                    EmitErr("{\"type\":\"devices\",\"devices\":" + lastJson + "}");
                } else if (cmd.Equals("DICTATE_STOP", StringComparison.OrdinalIgnoreCase)) {
                    DictateStop();
                } else if (cmd.StartsWith("DICTATE_START", StringComparison.OrdinalIgnoreCase)) {
                    string payload = cmd.Length > 13 ? cmd.Substring(13).TrimStart(' ') : "";
                    DictateStart(payload);
                } else if (cmd.Equals("STOP", StringComparison.OrdinalIgnoreCase)) {
                    StopCapture();
                    EmitErr("{\"type\":\"stopped\"}");
                } else if (cmd.StartsWith("START_PRIORITY", StringComparison.OrdinalIgnoreCase)) {
                    string csv = cmd.Length > 14 ? cmd.Substring(14).Trim() : "";
                    try {
                        var opened = StartCaptureByPriority(csv);
                        EmitErr("{\"type\":\"started\",\"id\":" + opened.Id + ",\"name\":\"" + JsonEscape(opened.Name) + "\"}");
                    } catch (Exception ex) {
                        EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(ex.Message) + "\"}");
                    }
                } else if (cmd.StartsWith("START", StringComparison.OrdinalIgnoreCase)) {
                    int id = 0;
                    string[] parts = cmd.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length >= 2) int.TryParse(parts[1], out id);
                    try {
                        string name = StartCapture(id);
                        EmitErr("{\"type\":\"started\",\"id\":" + id + ",\"name\":\"" + JsonEscape(name) + "\"}");
                    } catch (Exception ex) {
                        EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(ex.Message) + "\"}");
                    }
                }
            }
        } finally {
            done.Set();
            StopCapture();
            KillEar();
        }
    }

    public void CaptureUntilEof(int deviceId, string priorityCsv) {
        try {
            DeviceInfo opened;
            if (deviceId >= 0) {
                string name = StartCapture(deviceId);
                opened = new DeviceInfo { Id = deviceId, Name = name };
            } else {
                opened = StartCaptureByPriority(priorityCsv);
            }
            EmitErr("{\"type\":\"started\",\"id\":" + opened.Id + ",\"name\":\"" + JsonEscape(opened.Name) + "\"}");
        } catch (Exception ex) {
            EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(ex.Message) + "\"}");
            return;
        }
        try {
            // Stop as soon as stdin closes (caller drops pipe) or sends a line.
            Console.In.ReadLine();
        } catch {
        } finally {
            StopCapture();
            EmitErr("{\"type\":\"stopped\"}");
        }
    }

    public void Dispose() {
        StopCapture();
        KillEar();
    }
}
'@

Add-Type -TypeDefinition $csharp -Language CSharp

if ($List) {
    $json = [HuginnWinMic]::DevicesJson([HuginnWinMic]::ListDevices())
    [Console]::Out.WriteLine("{`"devices`":$json}")
    exit 0
}

$mic = New-Object HuginnWinMic
try {
    if ($Serve) {
        $mic.ServeLoop()
    } elseif ($Capture -ge 0 -or $CapturePriority -ne "") {
        $mic.CaptureUntilEof($Capture, $CapturePriority)
    } else {
        $json = [HuginnWinMic]::DevicesJson([HuginnWinMic]::ListDevices())
        [Console]::Out.WriteLine("{`"devices`":$json}")
    }
} finally {
    $mic.Dispose()
}
