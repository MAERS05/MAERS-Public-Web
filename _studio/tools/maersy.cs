/* Windows 桌面启动器，定位项目脚本并启动本机管理后台。 */

using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("Maersy")]
[assembly: AssemblyDescription("MAERS 本机管理后台启动器")]
[assembly: AssemblyProduct("Maersy")]

internal static class Maersy
{
    [STAThread]
    private static int Main(string[] args)
    {
        bool noBrowser = args.Length == 1 && args[0] == "--no-browser";
        if (args.Length != 0 && !noBrowser)
        {
            return Fail("用法为 Maersy.exe [--no-browser]", 2, noBrowser);
        }

        string projectRoot = AppDomain.CurrentDomain.BaseDirectory;
        string startupScript = Path.Combine(projectRoot, "_studio", "tools", "start_admin.ps1");
        if (!File.Exists(startupScript))
        {
            return Fail("找不到后台启动脚本。请将 Maersy.exe 放在项目根目录。", 1, noBrowser);
        }

        var startInfo = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"),
            Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + startupScript + "\"" +
                (noBrowser ? " -NoBrowser" : ""),
            WorkingDirectory = projectRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
        };

        try
        {
            using (Process startup = Process.Start(startInfo))
            {
                startup.WaitForExit();
                return startup.ExitCode;
            }
        }
        catch (Win32Exception error)
        {
            return Fail("无法启动后台。" + error.Message, 1, noBrowser);
        }
    }

    private static int Fail(string message, int exitCode, bool noBrowser)
    {
        if (noBrowser) Console.Error.WriteLine(message);
        else MessageBox.Show(message, "Maersy", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return exitCode;
    }
}
