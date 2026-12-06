using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

// One-time hardening tool for the WhatsApp bridge, run (as admin) on the host PC.
// It replaces Restart-WA-Bridge.exe and Install-WA-Watchdog.exe:
//   1. stops EVERY running bridge / watchdog (including copies whose command line is hidden)
//   2. adds a single-instance lock to bridge.js (a second copy exits at once, so two
//      copies can never fight over the WhatsApp login again)
//   3. installs the watchdog (heartbeat for the app, the restart button in the app,
//      and automatic restart when scheduled sends are stuck) as task WA-Bridge-Watchdog
//   4. starts the bridge ONLY through its scheduled task (starts at boot, restarts on failure)
//   5. verifies each step and writes everything to fix-wa-bridge.log in the bridge folder
static class Program
{
    const string BridgeTask = "WA-Bridge-Service";
    const string WatchdogTask = "WA-Bridge-Watchdog";
    const string DefaultDir = @"D:\Claude Projects\wa-bridge-service";
    const int LockPort = 47831;

    static StringBuilder buffered = new StringBuilder();
    static string logPath = null;

    static void Log(string s)
    {
        Console.WriteLine(s);
        string line = s + Environment.NewLine;
        if (logPath == null) { buffered.Append(line); return; }
        try { File.AppendAllText(logPath, line, Encoding.UTF8); } catch { }
    }

    static void SetLog(string dir)
    {
        logPath = Path.Combine(dir, "fix-wa-bridge.log");
        try { File.AppendAllText(logPath, Environment.NewLine + "===== " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " =====" + Environment.NewLine + buffered, Encoding.UTF8); } catch { }
    }

    static string Run(string file, string args, out int code)
    {
        var psi = new ProcessStartInfo(file, args) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        using (var p = Process.Start(psi))
        {
            string o = p.StandardOutput.ReadToEnd();
            string e = p.StandardError.ReadToEnd();
            p.WaitForExit();
            code = p.ExitCode;
            return (o + e).Trim();
        }
    }

    static string ReadTaskXml(string task)
    {
        var psi = new ProcessStartInfo("schtasks.exe", "/Query /TN \"" + task + "\" /XML") { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        using (var p = Process.Start(psi))
        {
            var ms = new MemoryStream();
            p.StandardOutput.BaseStream.CopyTo(ms);
            string err = p.StandardError.ReadToEnd();
            p.WaitForExit();
            if (p.ExitCode != 0) return null;
            byte[] b = ms.ToArray();
            bool utf16 = b.Length > 2 && (b[1] == 0 || (b[0] == 0xFF && b[1] == 0xFE));
            string s = utf16 ? Encoding.Unicode.GetString(b) : Encoding.UTF8.GetString(b);
            return s.TrimStart('\uFEFF');
        }
    }

    class Proc { public int Pid; public string Cmd; public string Path; }

    static List<Proc> NodeProcesses()
    {
        var list = new List<Proc>();
        using (var s = new ManagementObjectSearcher("SELECT ProcessId, CommandLine, ExecutablePath FROM Win32_Process WHERE Name='node.exe'"))
            foreach (ManagementObject o in s.Get())
                list.Add(new Proc { Pid = Convert.ToInt32(o["ProcessId"]), Cmd = (o["CommandLine"] as string) ?? "", Path = (o["ExecutablePath"] as string) ?? "" });
        return list;
    }

    // PIDs listening on the lock port (netstat works for every user's processes when elevated)
    static List<int> LockHolders()
    {
        var res = new List<int>();
        int code;
        string o = Run("netstat.exe", "-ano -p tcp", out code);
        foreach (string line in o.Split('\n'))
        {
            var m = Regex.Match(line, @"^\s*TCP\s+127\.0\.0\.1:" + LockPort + @"\s+\S+\s+LISTENING\s+(\d+)", RegexOptions.IgnoreCase);
            if (m.Success) res.Add(int.Parse(m.Groups[1].Value));
        }
        return res;
    }

    static void Kill(int pid)
    {
        int code;
        string o = Run("taskkill.exe", "/F /T /PID " + pid, out code);
        Log("   taskkill " + pid + " -> " + (code == 0 ? "ok" : o));
    }

    static string Resource(string name)
    {
        using (var rs = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
        using (var sr = new StreamReader(rs, Encoding.UTF8))
            return sr.ReadToEnd();
    }

    static int Main()
    {
        Console.Title = "Fix WhatsApp bridge";
        Log("=== Fix WhatsApp bridge (single instance + watchdog + auto-restart) ===");
        int result = 0;
        try
        {
            int code; string outp;

            // ---- 1. find the bridge folder and node
            Log("1) Reading the scheduled task '" + BridgeTask + "'...");
            string xml = ReadTaskXml(BridgeTask);
            string dir = DefaultDir, node = "node.exe";
            if (xml == null)
            {
                Log("   WARNING: task '" + BridgeTask + "' not found. Using " + DefaultDir + " and node from PATH. The bridge will not start at boot until the task exists.");
            }
            else
            {
                var wd = Regex.Match(xml, "<WorkingDirectory>(.*?)</WorkingDirectory>", RegexOptions.Singleline);
                if (wd.Success && wd.Groups[1].Value.Trim().Length > 0) dir = wd.Groups[1].Value.Trim();
                var cm = Regex.Match(xml, "<Command>(.*?)</Command>", RegexOptions.Singleline);
                if (cm.Success && cm.Groups[1].Value.Trim().Length > 0) node = cm.Groups[1].Value.Trim().Trim('"');
                if (!Regex.IsMatch(xml, "bridge\\.js", RegexOptions.IgnoreCase)) throw new Exception("The task '" + BridgeTask + "' does not run bridge.js.");
                var am = Regex.Match(xml, "<Arguments>(.*?)</Arguments>", RegexOptions.Singleline);
                Log("   task action: " + node + " " + (am.Success ? am.Groups[1].Value.Trim() : ""));
                if (!Regex.IsMatch(xml, "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>")) Log("   WARNING: ExecutionTimeLimit is not unlimited (PT0S). Windows may kill the bridge after 72 hours.");
                if (!Regex.IsMatch(xml, "<RestartOnFailure>")) Log("   WARNING: no restart-on-failure policy on the task.");
                if (!Regex.IsMatch(xml, "<LogonType>S4U</LogonType>")) Log("   WARNING: task logon type is not S4U.");
            }
            if (!Directory.Exists(dir)) throw new Exception("Bridge folder not found: " + dir);
            if (!File.Exists(Path.Combine(dir, "bridge.js"))) throw new Exception("bridge.js not found in " + dir);
            SetLog(dir);
            Log("   bridge folder: " + dir);
            Log("   log file: " + logPath);

            // ---- 2. stop everything
            Log("2) Stopping all bridge/watchdog processes...");
            Run("schtasks.exe", "/End /TN \"" + WatchdogTask + "\"", out code);
            Run("schtasks.exe", "/End /TN \"" + BridgeTask + "\"", out code);
            Thread.Sleep(1500);
            var seen = new List<int>();
            foreach (var p in NodeProcesses())
            {
                bool ours = Regex.IsMatch(p.Cmd, "bridge\\.js|watchdog\\.mjs", RegexOptions.IgnoreCase);
                Log("   node pid " + p.Pid + (ours ? "  [bridge/watchdog]" : "  [other]") + "  cmd=" + (p.Cmd.Length == 0 ? "(hidden)" : (p.Cmd.Length > 90 ? p.Cmd.Substring(0, 90) + "..." : p.Cmd)));
                if (ours) { Kill(p.Pid); seen.Add(p.Pid); }
            }
            foreach (var p in NodeProcesses())
                if (p.Cmd.Length == 0 && !seen.Contains(p.Pid))
                    Log("   NOTE: node pid " + p.Pid + " has a hidden command line (" + p.Path + "). If bridge messages keep looping after this tool, check whether it is a leftover bridge.");
            foreach (int pid in LockHolders()) if (!seen.Contains(pid)) { Log("   pid " + pid + " holds the lock port"); Kill(pid); }
            Thread.Sleep(1500);

            // ---- 3. single-instance lock
            Log("3) Adding the single-instance lock to bridge.js...");
            string lockJs = Path.Combine(dir, "single-instance.js");
            File.WriteAllText(lockJs, Resource("single-instance.js"), new UTF8Encoding(false));
            string bridgeJs = Path.Combine(dir, "bridge.js");
            string src = File.ReadAllText(bridgeJs, Encoding.UTF8);
            if (src.IndexOf("single-instance.js", StringComparison.Ordinal) >= 0)
            {
                Log("   bridge.js already imports the lock");
            }
            else
            {
                string bak = Path.Combine(dir, "bridge.js.bak-before-lock");
                if (!File.Exists(bak)) File.Copy(bridgeJs, bak);
                string eol = src.Contains("\r\n") ? "\r\n" : "\n";
                bool bom = src.Length > 0 && src[0] == '\uFEFF';
                if (bom) src = src.Substring(1);
                string head = "";
                // keep a shebang first if there is one
                var sb = Regex.Match(src, "^#![^\r\n]*(\r?\n)");
                if (sb.Success) { head = sb.Value; src = src.Substring(sb.Length); }
                File.WriteAllText(bridgeJs, head + "import \"./single-instance.js\";" + eol + src, new UTF8Encoding(bom));
                Log("   patched (backup: bridge.js.bak-before-lock)");
            }

            // ---- 4. watchdog file (the task is created after the bridge is up, once node.exe is known)
            Log("4) Writing watchdog.mjs...");
            File.WriteAllText(Path.Combine(dir, "watchdog.mjs"), Resource("watchdog.mjs"), new UTF8Encoding(false));
            if (xml == null) throw new Exception("Cannot create the watchdog task without the existing '" + BridgeTask + "' task to copy.");

            // ---- 5. start the bridge, only through its task
            Log("5) Starting the bridge through its scheduled task...");
            outp = Run("schtasks.exe", "/Run /TN \"" + BridgeTask + "\"", out code);
            if (code != 0) throw new Exception("schtasks /Run (bridge) failed: " + outp);
            Thread.Sleep(15000);
            var holders = LockHolders();
            if (holders.Count == 1) Log("   OK - exactly one bridge is running (pid " + holders[0] + ")");
            else { Log("   FAILED - expected exactly one bridge holding the lock, found " + holders.Count); result = 1; }

            // the real node.exe: the process that holds the lock (the task itself runs cmd.exe)
            string nodeExe = null;
            if (holders.Count == 1)
                foreach (var p in NodeProcesses()) if (p.Pid == holders[0]) nodeExe = p.Path;
            if (string.IsNullOrEmpty(nodeExe))
            {
                string w = Run("where.exe", "node", out code);
                if (code == 0 && w.Length > 0) nodeExe = w.Split(new[] { '\n' })[0].Trim();
            }
            Log("   node.exe: " + (nodeExe ?? "(not found)"));
            if (string.IsNullOrEmpty(nodeExe)) throw new Exception("Could not find node.exe.");

            // ---- 6. prove the lock works: a second copy must exit with code 3 at once
            if (holders.Count == 1)
            {
                // Only the lock module is started, never a full second bridge, so a broken lock
                // can't cause a second WhatsApp connection during the test.
                Log("6) Testing the lock (a second copy of the lock must exit with code 3)...");
                var psi = new ProcessStartInfo(nodeExe, "single-instance.js") { WorkingDirectory = dir, CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
                using (var p2 = Process.Start(psi))
                {
                    var outText = new StringBuilder();
                    p2.OutputDataReceived += (s, ev) => { if (ev.Data != null) outText.AppendLine(ev.Data); };
                    p2.ErrorDataReceived += (s, ev) => { if (ev.Data != null) outText.AppendLine(ev.Data); };
                    p2.BeginOutputReadLine();
                    p2.BeginErrorReadLine();
                    if (p2.WaitForExit(15000))
                    {
                        if (p2.ExitCode == 3) Log("   OK - the second copy refused to start (exit code 3)");
                        else { Log("   UNEXPECTED exit code " + p2.ExitCode + ": " + outText.ToString().Trim()); result = 1; }
                    }
                    else
                    {
                        Log("   FAILED - the lock test kept running, killing it. Output: " + outText.ToString().Trim());
                        try { p2.Kill(); } catch { }
                        result = 1;
                    }
                }
            }

            // ---- 7. watchdog task (direct node.exe action, same trigger/user/settings as the bridge task) + start
            Log("7) Creating and starting the watchdog task...");
            string exec = "<Exec><Command>" + nodeExe + "</Command><Arguments>watchdog.mjs</Arguments><WorkingDirectory>" + dir + "</WorkingDirectory></Exec>";
            if (!Regex.IsMatch(xml, "<Exec>.*?</Exec>", RegexOptions.Singleline)) throw new Exception("The bridge task has no <Exec> action to copy settings from.");
            string wxml = Regex.Replace(xml, "<Exec>.*?</Exec>", exec.Replace("$", "$$"), RegexOptions.Singleline);
            wxml = Regex.Replace(wxml, "<URI>.*?</URI>", "", RegexOptions.Singleline);
            string tmp = Path.Combine(Path.GetTempPath(), "wa-watchdog-task.xml");
            File.WriteAllText(tmp, wxml, Encoding.Unicode);
            outp = Run("schtasks.exe", "/Create /TN \"" + WatchdogTask + "\" /XML \"" + tmp + "\" /F", out code);
            File.Delete(tmp);
            if (code != 0) throw new Exception("schtasks /Create failed: " + outp);
            outp = Run("schtasks.exe", "/Run /TN \"" + WatchdogTask + "\"", out code);
            if (code != 0) throw new Exception("schtasks /Run (watchdog) failed: " + outp);
            Thread.Sleep(14000);
            string q = Run("schtasks.exe", "/Query /TN \"" + WatchdogTask + "\" /V /FO LIST", out code);
            foreach (string ln in q.Split(new[] { '\n' }))
                if (Regex.IsMatch(ln, "^\\s*(Status|Last Result|Last Run Time|Run As User|Task To Run)", RegexOptions.IgnoreCase)) Log("   " + ln.Trim());
            bool wdRunning = false;
            foreach (var p in NodeProcesses()) if (Regex.IsMatch(p.Cmd, "watchdog\\.mjs", RegexOptions.IgnoreCase)) wdRunning = true;
            string wlog = Path.Combine(dir, "watchdog.log");
            Log("--- last lines of watchdog.log ---");
            if (File.Exists(wlog))
            {
                var lines = File.ReadAllLines(wlog);
                for (int i = Math.Max(0, lines.Length - 6); i < lines.Length; i++) Log(lines[i]);
            }
            else Log("(no log yet)");
            Log("----------------------------------");
            if (wdRunning) Log("   OK - the watchdog is running");
            else { Log("   FAILED - the watchdog is not running, see the log above"); result = 1; }

            Log("");
            if (result == 0) Log("ALL DONE. Do NOT start 'node bridge.js' by hand any more and do not use the old Restart/Install exe files. In the app the 'WhatsApp service' card should turn green within a minute.");
            else Log("FINISHED WITH PROBLEMS. Send the file " + logPath + " (or copy the text above).");
        }
        catch (Exception e)
        {
            Log("ERROR: " + e.Message);
            Log(e.ToString());
            result = 1;
        }
        Log("");
        Console.WriteLine("Press any key to close...");
        try { Console.ReadKey(true); } catch (InvalidOperationException) { }
        return result;
    }
}
