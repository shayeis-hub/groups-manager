using System;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

// One-time installer for the WhatsApp bridge watchdog, to be run (as admin) on
// the host PC. It:
//   1. reads the existing "WA-Bridge-Service" scheduled task to learn the bridge folder
//   2. writes watchdog.mjs (embedded in this exe) into that folder
//   3. clones the bridge task as "WA-Bridge-Watchdog" (same boot trigger, same
//      user, same unlimited run time and restart-on-failure) but running
//      watchdog.mjs instead of bridge.js
//   4. starts it and shows its log so you can see that it connected
static class Program
{
    const string BridgeTask = "WA-Bridge-Service";
    const string WatchdogTask = "WA-Bridge-Watchdog";
    const string DefaultDir = @"D:\Claude Projects\wa-bridge-service";

    static string Run(string file, string args, out int code)
    {
        var psi = new ProcessStartInfo(file, args) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.Unicode };
        using (var p = Process.Start(psi))
        {
            string o = p.StandardOutput.ReadToEnd();
            string e = p.StandardError.ReadToEnd();
            p.WaitForExit();
            code = p.ExitCode;
            return o + e;
        }
    }

    static bool WatchdogRunning()
    {
        using (var s = new ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE Name='node.exe'"))
            foreach (ManagementObject o in s.Get())
            {
                var cl = o["CommandLine"] as string;
                if (cl != null && cl.IndexOf("watchdog.mjs", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            }
        return false;
    }

    static int Main()
    {
        Console.Title = "Install WhatsApp bridge watchdog";
        Console.WriteLine("=== Installing WhatsApp bridge watchdog ===");
        int result = 0;
        try
        {
            int code;
            Console.WriteLine("1) Reading the existing task '" + BridgeTask + "'...");
            // schtasks /XML prints UTF-8 or UTF-16 depending on version; read raw bytes instead
            string xml = ReadTaskXml(BridgeTask);
            string dir = DefaultDir;
            var wd = Regex.Match(xml, "<WorkingDirectory>(.*?)</WorkingDirectory>", RegexOptions.Singleline);
            if (wd.Success && wd.Groups[1].Value.Trim().Length > 0) dir = wd.Groups[1].Value.Trim();
            Console.WriteLine("   bridge folder: " + dir);
            if (!Directory.Exists(dir)) throw new Exception("Folder not found: " + dir);
            if (!Regex.IsMatch(xml, "bridge\\.js", RegexOptions.IgnoreCase)) throw new Exception("The task '" + BridgeTask + "' does not run bridge.js, cannot clone it.");

            Console.WriteLine("2) Writing watchdog.mjs...");
            using (var rs = Assembly.GetExecutingAssembly().GetManifestResourceStream("watchdog.mjs"))
            using (var fs = File.Create(Path.Combine(dir, "watchdog.mjs")))
                rs.CopyTo(fs);

            Console.WriteLine("3) Creating the task '" + WatchdogTask + "'...");
            string wxml = Regex.Replace(xml, "bridge\\.js", "watchdog.mjs", RegexOptions.IgnoreCase);
            wxml = Regex.Replace(wxml, "<URI>.*?</URI>", "", RegexOptions.Singleline);
            string tmp = Path.Combine(Path.GetTempPath(), "wa-watchdog-task.xml");
            File.WriteAllText(tmp, wxml, Encoding.Unicode);
            string outp = Run("schtasks.exe", "/Create /TN \"" + WatchdogTask + "\" /XML \"" + tmp + "\" /F", out code);
            File.Delete(tmp);
            if (code != 0) throw new Exception("schtasks /Create failed: " + outp.Trim());
            Console.WriteLine("   created");

            Console.WriteLine("4) Starting it...");
            string log = Path.Combine(dir, "watchdog.log");
            if (WatchdogRunning()) { Run("schtasks.exe", "/End /TN \"" + WatchdogTask + "\"", out code); Thread.Sleep(2000); }
            outp = Run("schtasks.exe", "/Run /TN \"" + WatchdogTask + "\"", out code);
            if (code != 0) throw new Exception("schtasks /Run failed: " + outp.Trim());
            Thread.Sleep(12000);

            bool running = WatchdogRunning();
            Console.WriteLine();
            Console.WriteLine("--- last lines of watchdog.log ---");
            if (File.Exists(log))
            {
                var lines = File.ReadAllLines(log);
                for (int i = Math.Max(0, lines.Length - 6); i < lines.Length; i++) Console.WriteLine(lines[i]);
            }
            else Console.WriteLine("(no log yet)");
            Console.WriteLine("----------------------------------");
            if (running) Console.WriteLine("OK - the watchdog is running. In the app, the card 'WhatsApp service on the host PC' should show it within a minute.");
            else { Console.WriteLine("FAILED - the watchdog is not running, see the log above."); result = 1; }
        }
        catch (Exception e)
        {
            Console.WriteLine("ERROR: " + e.Message);
            result = 1;
        }
        Console.WriteLine();
        Console.WriteLine("Press any key to close...");
        try { Console.ReadKey(true); } catch (InvalidOperationException) { }
        return result;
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
            if (p.ExitCode != 0) throw new Exception("Task '" + task + "' not found (" + err.Trim() + ")");
            byte[] b = ms.ToArray();
            // UTF-16 LE output has many zero bytes; otherwise treat as UTF-8
            bool utf16 = b.Length > 2 && (b[1] == 0 || (b[0] == 0xFF && b[1] == 0xFE));
            string s = utf16 ? Encoding.Unicode.GetString(b) : Encoding.UTF8.GetString(b);
            return s.TrimStart('\uFEFF');
        }
    }
}
