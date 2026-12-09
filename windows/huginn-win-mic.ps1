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
    private IntPtr _hWaveIn = IntPtr.Zero;
    private WaveInProc _callback;
    private byte[][] _buffers;
    private GCHandle[] _bufHandles;
    private IntPtr[] _hdrPtrs;
    private BlockingCollection<int> _readyQueue;
    private Thread _writerThread;
    private volatile bool _recording;
    private Stream _stdout;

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

    public static DeviceInfo PickByPriority(List<DeviceInfo> devices, string priorityCsv) {
        if (devices == null || devices.Count == 0) return null;
        if (!string.IsNullOrWhiteSpace(priorityCsv)) {
            string[] tokens = priorityCsv.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string raw in tokens) {
                string needle = raw.Trim();
                if (needle.Length == 0) continue;
                foreach (var d in devices) {
                    if (d.Name.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) {
                        return d;
                    }
                }
            }
        }
        return devices[0];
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

    private static void EmitErr(string json) {
        Console.Error.WriteLine(json);
        Console.Error.Flush();
    }

    public bool IsRecording { get { return _recording; } }

    public string StartCapture(int deviceId) {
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

            _stdout = Console.OpenStandardOutput();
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
        var stdout = _stdout;
        try {
            foreach (int idx in q.GetConsumingEnumerable()) {
                if (!_recording) break;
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
            // Stdout closed or stopped.
        }
    }

    public void StopCapture() {
        lock (_stateLock) {
            StopCaptureInternal();
        }
    }

    private void StopCaptureInternal() {
        _recording = false;
        var q = _readyQueue;
        if (q != null) {
            try { q.CompleteAdding(); } catch { }
        }
        if (_hWaveIn != IntPtr.Zero) {
            try { waveInStop(_hWaveIn); } catch { }
            try { waveInReset(_hWaveIn); } catch { }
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
                } else if (cmd.Equals("STOP", StringComparison.OrdinalIgnoreCase)) {
                    StopCapture();
                    EmitErr("{\"type\":\"stopped\"}");
                } else if (cmd.StartsWith("START_PRIORITY", StringComparison.OrdinalIgnoreCase)) {
                    string csv = cmd.Length > 14 ? cmd.Substring(14).Trim() : "";
                    var devs = ListDevices();
                    var picked = PickByPriority(devs, csv);
                    if (picked == null) {
                        EmitErr("{\"type\":\"error\",\"message\":\"No Windows recording devices found\"}");
                    } else {
                        try {
                            string name = StartCapture(picked.Id);
                            EmitErr("{\"type\":\"started\",\"id\":" + picked.Id + ",\"name\":\"" + JsonEscape(name) + "\"}");
                        } catch (Exception firstEx) {
                            if (picked.Id != 0 && devs.Count > 0) {
                                try {
                                    string name = StartCapture(0);
                                    EmitErr("{\"type\":\"started\",\"id\":0,\"name\":\"" + JsonEscape(name) + "\"}");
                                } catch (Exception fbEx) {
                                    EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(fbEx.Message) + "\"}");
                                }
                            } else {
                                EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(firstEx.Message) + "\"}");
                            }
                        }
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
        }
    }

    public void CaptureUntilEof(int deviceId, string priorityCsv) {
        var devices = ListDevices();
        if (devices.Count == 0) {
            EmitErr("{\"type\":\"error\",\"message\":\"No Windows recording devices found\"}");
            return;
        }
        DeviceInfo chosen;
        if (deviceId >= 0 && deviceId < devices.Count) {
            chosen = devices[deviceId];
        } else {
            chosen = PickByPriority(devices, priorityCsv);
        }
        try {
            string name = StartCapture(chosen.Id);
            EmitErr("{\"type\":\"started\",\"id\":" + chosen.Id + ",\"name\":\"" + JsonEscape(name) + "\"}");
        } catch (Exception firstEx) {
            if (chosen.Id != 0 && devices.Count > 0) {
                try {
                    string name = StartCapture(0);
                    EmitErr("{\"type\":\"started\",\"id\":0,\"name\":\"" + JsonEscape(name) + "\"}");
                } catch (Exception fbEx) {
                    EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(fbEx.Message) + "\"}");
                    return;
                }
            } else {
                EmitErr("{\"type\":\"error\",\"message\":\"" + JsonEscape(firstEx.Message) + "\"}");
                return;
            }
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
