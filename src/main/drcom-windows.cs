using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public static class GdutDrcom
{
    private delegate bool Visit(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visit visit, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr window, Visit visit, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] private static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsChild(IntPtr window, IntPtr child);
    [DllImport("user32.dll")] private static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr SendMessageText(IntPtr window, uint message, UIntPtr size,
        StringBuilder text, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", ExactSpelling = true)]
    private static extern IntPtr SendMessageValue(IntPtr window, uint message, UIntPtr value,
        IntPtr handle, uint flags, uint timeout, out UIntPtr result);

    private const uint WindowOwner = 4;
    private const uint WindowClose = 0x0010;
    private const uint WindowGetText = 0x000D;
    private const uint WindowCommand = 0x0111;
    private const uint ButtonClick = 0x00F5;
    private const uint StopIfHung = 3;
    private const int ConfirmId = 1;

    private static readonly Regex ErrorCode = new Regex(
        @"(?:[(\uFF08]\s*|\b(?:error(?:\s+code)?|code)\s*[:\uFF1A]?\s*|(?:\u9519\u8BEF(?:\u4EE3\u7801)?|\u51FA\u9519)\s*[:\uFF1A]?\s*)(?<code>[0-9]{3})(?![0-9])",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex Mnemonic = new Regex(@"\s*[(\uFF08]&[a-z][)\uFF09]\s*$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private sealed class Popup
    {
        public readonly IntPtr Window;
        public readonly IntPtr BlockedWindow;
        public readonly IntPtr Confirm;
        public readonly int Code;

        public Popup(IntPtr window, IntPtr blockedWindow, IntPtr confirm, int code)
        {
            Window = window;
            BlockedWindow = blockedWindow;
            Confirm = confirm;
            Code = code;
        }
    }

    private sealed class DialButton
    {
        public readonly int ProcessId;
        public readonly IntPtr MainWindow;
        public readonly IntPtr Control;

        public DialButton(int processId, IntPtr mainWindow, IntPtr control)
        {
            ProcessId = processId;
            MainWindow = mainWindow;
            Control = control;
        }
    }

    private static bool Owns(IntPtr window, int pid)
    {
        uint owner;
        return window != IntPtr.Zero && GetWindowThreadProcessId(window, out owner) != 0 && owner == (uint)pid;
    }

    private static string ClassName(IntPtr window)
    {
        var name = new StringBuilder(64);
        GetClassName(window, name, name.Capacity);
        return name.ToString();
    }

    private static bool IsButton(IntPtr window)
    {
        string name = ClassName(window);
        return String.Equals(name, "Button", StringComparison.OrdinalIgnoreCase)
            || name.StartsWith("WindowsForms10.BUTTON.", StringComparison.OrdinalIgnoreCase);
    }

    private static string ReadText(IntPtr window)
    {
        var text = new StringBuilder(512);
        UIntPtr result;
        return SendMessageText(window, WindowGetText, new UIntPtr((uint)text.Capacity), text, StopIfHung, 160, out result)
            == IntPtr.Zero ? String.Empty : text.ToString().Trim();
    }

    private static string ReadLabel(IntPtr window)
    {
        return Mnemonic.Replace(ReadText(window), "").Replace("&", "").Trim().ToLowerInvariant();
    }

    private static bool IsDialLabel(string label)
    {
        return label == "login" || label == "log in" || label == "dial"
            || label == "\u767B\u5F55" || label == "\u767B \u5F55" || label == "\u62E8\u53F7";
    }

    private static bool VisibleOwned(IntPtr window, int pid)
    {
        return Owns(window, pid) && IsWindowVisible(window);
    }

    private static IntPtr FindBlockedWindow(IntPtr window, int pid)
    {
        if (!VisibleOwned(window, pid) || !IsWindowEnabled(window) || IsIconic(window)) return IntPtr.Zero;
        IntPtr owner = GetWindow(window, WindowOwner);
        bool standardDialog = ClassName(window) == "#32770";
        if (owner != IntPtr.Zero)
            return Owns(owner, pid) && (standardDialog || !IsWindowEnabled(owner)) ? owner : IntPtr.Zero;
        if (!standardDialog) return IntPtr.Zero;

        // An ownerless task-modal dialog disables another root on the same UI thread.
        // Require that separate root so an ordinary dialog-based main window is excluded.
        uint windowProcess;
        uint thread = GetWindowThreadProcessId(window, out windowProcess);
        IntPtr blocked = IntPtr.Zero;
        EnumWindows(delegate(IntPtr candidate, IntPtr data) {
            if (candidate == window || !VisibleOwned(candidate, pid) || IsWindowEnabled(candidate)
                || GetWindow(candidate, WindowOwner) != IntPtr.Zero) return true;
            uint candidateProcess;
            if (GetWindowThreadProcessId(candidate, out candidateProcess) != thread) return true;
            blocked = candidate;
            return false;
        }, IntPtr.Zero);
        return blocked;
    }

    private static bool IsStaticControl(IntPtr control)
    {
        string type = ClassName(control);
        return String.Equals(type, "Static", StringComparison.OrdinalIgnoreCase)
            || type.StartsWith("WindowsForms10.STATIC.", StringComparison.OrdinalIgnoreCase);
    }

    private static IntPtr FindSimpleConfirm(IntPtr window, int pid)
    {
        if (ClassName(window) != "#32770") return IntPtr.Zero;
        IntPtr confirm = GetDlgItem(window, ConfirmId);
        if (!VisibleOwned(confirm, pid) || !IsWindowEnabled(confirm) || GetParent(confirm) != window
            || !IsButton(confirm)) return IntPtr.Zero;

        bool simple = true;
        EnumChildWindows(window, delegate(IntPtr child, IntPtr data) {
            if (child == confirm || !VisibleOwned(child, pid) || IsStaticControl(child)) return true;
            simple = false;
            return false;
        }, IntPtr.Zero);
        return simple ? confirm : IntPtr.Zero;
    }

    private static int DiagnosticCode(string text)
    {
        Match match = ErrorCode.Match(text);
        return match.Success ? Int32.Parse(match.Groups["code"].Value) : 0;
    }

    private static Popup ReadPopup(IntPtr window, int pid)
    {
        IntPtr blocked = FindBlockedWindow(window, pid);
        if (blocked == IntPtr.Zero) return null;

        IntPtr confirm = FindSimpleConfirm(window, pid);
        int code = DiagnosticCode(ReadText(window));
        if (code == 0) {
            int remaining = 4;
            EnumChildWindows(window, delegate(IntPtr child, IntPtr data) {
                if (!VisibleOwned(child, pid) || !IsStaticControl(child)) return true;
                code = DiagnosticCode(ReadText(child));
                return code == 0 && --remaining > 0;
            }, IntPtr.Zero);
        }
        return new Popup(window, blocked, confirm, code);
    }

    private static bool SamePopup(Popup original, int pid)
    {
        return FindBlockedWindow(original.Window, pid) == original.BlockedWindow;
    }

    private static Popup FindPopup(int pid)
    {
        Popup popup = null;
        EnumWindows(delegate(IntPtr window, IntPtr data) {
            popup = ReadPopup(window, pid);
            return popup == null;
        }, IntPtr.Zero);
        return popup;
    }

    private static bool NotifyClick(IntPtr parent, IntPtr button, int id)
    {
        UIntPtr result;
        // BN_CLICKED is zero in the high word; the low word identifies the exact button.
        return SendMessageValue(parent, WindowCommand, new UIntPtr((uint)id), button, StopIfHung, 500,
            out result) != IntPtr.Zero;
    }

    private static string DismissPopup(Popup popup, int pid)
    {
        if (SamePopup(popup, pid)) {
            if (CanClickConfirm(popup, pid)) NotifyClick(popup.Window, popup.Confirm, ConfirmId);
            else SendDialogMessage(popup.Window, WindowClose);
        }
        if (WaitUntilHidden(popup.Window, pid)) return "dismissed:" + popup.Code;
        if (SamePopup(popup, pid) && CanClickConfirm(popup, pid)) SendDialogMessage(popup.Confirm, ButtonClick);
        return (WaitUntilHidden(popup.Window, pid) ? "dismissed:" : "blocked:") + popup.Code;
    }

    private static bool CanClickConfirm(Popup popup, int pid)
    {
        return popup.Confirm != IntPtr.Zero && FindSimpleConfirm(popup.Window, pid) == popup.Confirm;
    }

    private static void SendDialogMessage(IntPtr window, uint message)
    {
        UIntPtr result;
        SendMessageValue(window, message, UIntPtr.Zero, IntPtr.Zero, StopIfHung, 400, out result);
    }

    private static bool WaitUntilHidden(IntPtr window, int pid)
    {
        var wait = Stopwatch.StartNew();
        while (VisibleOwned(window, pid) && wait.ElapsedMilliseconds < 500) Thread.Sleep(40);
        return !VisibleOwned(window, pid);
    }

    private static string RestartPopup(Popup popup, Process process)
    {
        int pid = process.Id;
        if (!SamePopup(popup, pid)) return VisibleOwned(popup.Window, pid) ? "blocked:" + popup.Code : "dismissed:" + popup.Code;
        IntPtr owner = popup.BlockedWindow;
        try {
            // Ask the verified client to close before stopping a stuck instance.
            if (Owns(owner, pid) && PostMessageW(owner, WindowClose, IntPtr.Zero, IntPtr.Zero) && process.WaitForExit(1500))
                return "retry:" + popup.Code;
            if (process.HasExited) return "retry:" + popup.Code;
            if (!SamePopup(popup, pid)) return VisibleOwned(popup.Window, pid) ? "blocked:" + popup.Code : "dismissed:" + popup.Code;
            process.Kill();
            return (process.WaitForExit(2000) ? "retry:" : "pending:") + popup.Code;
        }
        catch (InvalidOperationException) { return "pending:" + popup.Code; }
        catch (Win32Exception) { return "pending:" + popup.Code; }
    }

    private static void FindDialButtons(int pid, List<DialButton> buttons)
    {
        EnumWindows(delegate(IntPtr main, IntPtr data) {
            if (!VisibleOwned(main, pid) || !IsWindowEnabled(main) || IsIconic(main) || GetWindow(main, WindowOwner) != IntPtr.Zero)
                return true;
            EnumChildWindows(main, delegate(IntPtr child, IntPtr unused) {
                if (VisibleOwned(child, pid) && IsWindowEnabled(child) && IsButton(child) && IsDialLabel(ReadLabel(child)))
                    buttons.Add(new DialButton(pid, main, child));
                return buttons.Count < 2;
            }, IntPtr.Zero);
            return buttons.Count < 2;
        }, IntPtr.Zero);
    }

    private static bool ClickDial(DialButton button)
    {
        int pid = button.ProcessId;
        if (!VisibleOwned(button.MainWindow, pid) || !IsWindowEnabled(button.MainWindow) || IsIconic(button.MainWindow)
            || GetWindow(button.MainWindow, WindowOwner) != IntPtr.Zero || !IsChild(button.MainWindow, button.Control)
            || !VisibleOwned(button.Control, pid) || !IsWindowEnabled(button.Control) || !IsButton(button.Control)
            || !IsDialLabel(ReadLabel(button.Control))) return false;
        int id = GetDlgCtrlID(button.Control);
        IntPtr parent = GetParent(button.Control);
        if (id <= 0 || id > 0xFFFF) return false;
        for (IntPtr ancestor = parent; ancestor != button.MainWindow; ancestor = GetParent(ancestor)) {
            if (!VisibleOwned(ancestor, pid) || !IsWindowEnabled(ancestor)) return false;
        }
        return NotifyClick(parent, button.Control, id);
    }

    private static bool ExactClient(Process process, string path, int session)
    {
        try {
            return !process.HasExited && process.SessionId == session
                && String.Equals(process.MainModule.FileName, path, StringComparison.OrdinalIgnoreCase);
        }
        catch (InvalidOperationException) { return false; }
        catch (Win32Exception) { return false; }
    }

    private static bool IsOnlyExactClient(Process active, string path, int session)
    {
        if (!ExactClient(active, path, session)) return false;
        Process[] clients = Process.GetProcessesByName("DrMain");
        try {
            foreach (Process client in clients) {
                if (client.Id == active.Id) continue;
                try {
                    if (client.HasExited || client.SessionId != session) continue;
                    ProcessModule module = client.MainModule;
                    if (module == null || String.Equals(module.FileName, path, StringComparison.OrdinalIgnoreCase)) return false;
                }
                catch (InvalidOperationException) { continue; }
                catch (Win32Exception) { return false; }
            }
            return true;
        }
        finally {
            foreach (Process client in clients) client.Dispose();
        }
    }

    private static string RestartStalled(Process process, string path, int session, bool restartOnPopup)
    {
        if (!IsOnlyExactClient(process, path, session)) return "no-redial";
        int pid = process.Id;
        try {
            Popup popup = FindPopup(pid);
            if (popup != null) return restartOnPopup ? RestartPopup(popup, process) : DismissPopup(popup, pid);
            IntPtr main = process.MainWindowHandle;
            if (Owns(main, pid) && GetWindow(main, WindowOwner) == IntPtr.Zero &&
                PostMessageW(main, WindowClose, IntPtr.Zero, IntPtr.Zero) && process.WaitForExit(1500)) return "stalled-retry";
            if (process.HasExited) return "stalled-retry";

            if (!IsOnlyExactClient(process, path, session)) return "no-redial";
            popup = FindPopup(pid);
            if (popup != null) return restartOnPopup ? RestartPopup(popup, process) : DismissPopup(popup, pid);
            process.Kill();
            return process.WaitForExit(2000) ? "stalled-retry" : "stalled-pending";
        }
        catch (InvalidOperationException) { return "stalled-pending"; }
        catch (Win32Exception) { return "stalled-pending"; }
    }

    public static string Inspect(string path, int session, bool restartOnPopup, bool redial, bool restartIfNoDialButton)
    {
        var processes = new List<Process>(Process.GetProcessesByName("DrMain"));
        try
        {
            bool running = false;
            var exactProcesses = new List<Process>();
            foreach (Process process in processes)
            {
                string image;
                try
                {
                    if (process.SessionId != session) continue;
                    running = true;
                    image = process.MainModule.FileName;
                }
                catch (InvalidOperationException) { continue; }
                catch (Win32Exception) { continue; }

                if (!String.Equals(image, path, StringComparison.OrdinalIgnoreCase)) continue;
                exactProcesses.Add(process);
                Popup popup = FindPopup(process.Id);
                if (popup != null) return restartOnPopup ? RestartPopup(popup, process) : DismissPopup(popup, process.Id);
            }

            if (redial && exactProcesses.Count > 0) {
                var buttons = new List<DialButton>();
                foreach (Process process in exactProcesses) {
                    FindDialButtons(process.Id, buttons);
                    if (buttons.Count > 1) break;
                }
                if (buttons.Count == 1 && ClickDial(buttons[0])) return "dialed";
                if (restartIfNoDialButton && exactProcesses.Count == 1)
                    return RestartStalled(exactProcesses[0], path, session, restartOnPopup);
                return "no-redial";
            }
            return running ? "present" : "absent";
        }
        finally
        {
            foreach (Process process in processes) process.Dispose();
        }
    }
}
