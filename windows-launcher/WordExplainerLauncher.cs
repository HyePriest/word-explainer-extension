using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

[assembly: AssemblyTitle("Word Explainer Launcher")]
[assembly: AssemblyDescription("Open PDF files and look up selected text with the Word Explainer Chrome extension")]
[assembly: AssemblyCompany("Word Explainer")]
[assembly: AssemblyProduct("Word Explainer")]
[assembly: AssemblyVersion("2.7.0.0")]
[assembly: AssemblyFileVersion("2.7.0.0")]

// 三种调用方式：
//   WordExplainerLauncher.exe "D:\book.pdf"
//       在插件的 PDF 阅读器中打开文件（交给 WordExplainerLauncher.ps1 传输）。
//   WordExplainerLauncher.exe "wordexplainer://lookup/?mode=ZH&rect=x,y,dx,dy&text=..."
//       由 SumatraPDF 的 SelectionHandlers URL 通过已注册的 wordexplainer: 协议调用。
//   WordExplainerLauncher.exe --lookup --mode ZH --file "C:\...\selection.txt" --rect "x,y,dx,dy" --doc "D:\book.pdf" --page 12
//       由 SumatraPDF 3.7+ 的 SelectionHandlers Exe 调用，没有 URL 长度限制。
internal static class Program
{
    private const string Caption = "Word Explainer Launcher";
    private const string ProtocolPrefix = "wordexplainer:";
    // Windows 命令行上限为 32767 个字符，给 Chrome 路径和其他参数留出余量。
    private const int MaxEncodedTextLength = 28000;

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            // 与 SumatraPDF 一样使用物理像素坐标，鼠标位置才能和选区坐标对应。
            try { SetProcessDPIAware(); } catch { }

            if (args == null || args.Length == 0 || string.IsNullOrWhiteSpace(args[0]))
            {
                throw new ArgumentException("No PDF file or lookup request was supplied.");
            }

            string first = args[0].Trim();
            if (first.StartsWith(ProtocolPrefix, StringComparison.OrdinalIgnoreCase))
            {
                LookupRequest request = LookupRequest.FromProtocolUrl(first);
                OpenLookupWindow(request);
                return 0;
            }
            if (string.Equals(first, "--lookup", StringComparison.OrdinalIgnoreCase))
            {
                LookupRequest request = LookupRequest.FromArguments(args);
                OpenLookupWindow(request);
                return 0;
            }

            OpenPdf(args[0]);
            return 0;
        }
        catch (Exception error)
        {
            WriteLog(error.Message);
            MessageBox.Show(error.Message, Caption, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string InstallDirectory
    {
        get { return AppDomain.CurrentDomain.BaseDirectory; }
    }

    private static void OpenPdf(string pdfPath)
    {
        string scriptPath = Path.Combine(InstallDirectory, "WordExplainerLauncher.ps1");
        if (!File.Exists(scriptPath))
        {
            throw new FileNotFoundException("Word Explainer launcher script is missing.", scriptPath);
        }

        string powershellPath = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.System),
            @"WindowsPowerShell\v1.0\powershell.exe"
        );
        if (!File.Exists(powershellPath)) powershellPath = "powershell.exe";

        ProcessStartInfo startInfo = new ProcessStartInfo();
        startInfo.FileName = powershellPath;
        startInfo.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "
            + Quote(scriptPath) + " " + Quote(pdfPath);
        startInfo.UseShellExecute = false;
        startInfo.CreateNoWindow = true;
        Process.Start(startInfo);
    }

    private static void OpenLookupWindow(LookupRequest request)
    {
        LauncherConfig config = LauncherConfig.Load(Path.Combine(InstallDirectory, "config.json"));
        if (string.IsNullOrEmpty(request.Rect))
        {
            // 旧版 SumatraPDF 不提供选区坐标；按下快捷键或点菜单时鼠标通常就在选区附近。
            Point cursor = Cursor.Position;
            request.Rect = cursor.X.ToString(CultureInfo.InvariantCulture) + ","
                + cursor.Y.ToString(CultureInfo.InvariantCulture) + ",0,0";
        }

        StringBuilder url = new StringBuilder();
        url.Append("chrome-extension://").Append(config.ExtensionId).Append("/lookup/lookup.html");
        url.Append("?mode=").Append(request.Mode);
        url.Append("&rect=").Append(Uri.EscapeDataString(request.Rect));
        if (!string.IsNullOrEmpty(request.Title)) url.Append("&title=").Append(Uri.EscapeDataString(request.Title));
        if (request.Page > 0) url.Append("&page=").Append(request.Page.ToString(CultureInfo.InvariantCulture));
        // text 放在最后，方便排查；内容已完整编码，不会混入其他参数。
        url.Append("&text=").Append(EncodeTextWithinLimit(request.Text, MaxEncodedTextLength));

        ProcessStartInfo startInfo = new ProcessStartInfo();
        startInfo.FileName = config.FindChrome();
        startInfo.Arguments = Quote("--profile-directory=" + config.ProfileDirectory.Replace("\"", ""))
            + " " + Quote("--app=" + url.ToString());
        startInfo.UseShellExecute = false;
        Process.Start(startInfo);
    }

    // 按字符（而不是字节）截断，避免切开汉字或代理对。
    internal static string EncodeTextWithinLimit(string text, int maxEncodedLength)
    {
        StringBuilder encoded = new StringBuilder();
        int index = 0;
        while (index < text.Length)
        {
            int length = char.IsSurrogatePair(text, index) ? 2 : 1;
            string piece = Uri.EscapeDataString(text.Substring(index, length));
            if (encoded.Length + piece.Length > maxEncodedLength) break;
            encoded.Append(piece);
            index += length;
        }
        return encoded.ToString();
    }

    internal static string Quote(string value)
    {
        return "\"" + value.Replace("\"", "\\\"") + "\"";
    }

    internal static void WriteLog(string message)
    {
        try
        {
            string logPath = Path.Combine(InstallDirectory, "launcher.log");
            if (File.Exists(logPath) && new FileInfo(logPath).Length > 262144) File.WriteAllText(logPath, "");
            File.AppendAllText(
                logPath,
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + " " + message + Environment.NewLine,
                Encoding.UTF8
            );
        }
        catch { }
    }
}

internal sealed class LookupRequest
{
    public string Mode = "ZH";
    public string Text = "";
    public string Rect = "";
    public string Title = "";
    public int Page;

    private static readonly Regex RectPattern = new Regex(@"^-?\d+,-?\d+,-?\d+,-?\d+$");

    // wordexplainer://lookup/?mode=ZH&rect=...&text=...
    // text 必须是最后一个参数：旧版 SumatraPDF 不会编码选中文字里的 & 和 =，
    // 因此把 text= 之后的全部内容都当作文字。
    public static LookupRequest FromProtocolUrl(string url)
    {
        LookupRequest request = new LookupRequest();
        int query = url.IndexOf('?');
        if (query < 0) throw new ArgumentException("The lookup link does not contain any text.");
        string rest = url.Substring(query + 1);

        int textIndex = FindParameter(rest, "text");
        string head = textIndex >= 0 ? rest.Substring(0, textIndex) : rest;
        if (textIndex >= 0) request.Text = Decode(rest.Substring(textIndex + "text=".Length));

        foreach (string part in head.Split('&'))
        {
            int equals = part.IndexOf('=');
            if (equals <= 0) continue;
            string key = part.Substring(0, equals).ToLowerInvariant();
            string value = Decode(part.Substring(equals + 1));
            request.Apply(key, value);
        }
        request.Finish();
        return request;
    }

    // --lookup --mode ZH --file path --rect x,y,dx,dy --doc path --page n [--text "..."]
    public static LookupRequest FromArguments(string[] args)
    {
        LookupRequest request = new LookupRequest();
        string file = null;
        for (int i = 1; i < args.Length; i++)
        {
            string key = args[i].TrimStart('-').ToLowerInvariant();
            string value = i + 1 < args.Length ? args[i + 1] : "";
            if (key == "file") { file = value; i++; }
            else if (key == "doc") { request.Title = SafeFileName(value); i++; }
            else if (key == "mode" || key == "rect" || key == "page" || key == "text" || key == "title")
            {
                request.Apply(key, value);
                i++;
            }
        }

        if (!string.IsNullOrEmpty(file))
        {
            string path = file.Trim().Trim('"');
            if (!File.Exists(path)) throw new FileNotFoundException("SumatraPDF did not pass the selected text file.", path);
            // SumatraPDF 下一次查词会覆盖同一个临时文件，所以立即读完。
            request.Text = File.ReadAllText(path, Encoding.UTF8);
        }
        request.Finish();
        return request;
    }

    private void Apply(string key, string value)
    {
        switch (key)
        {
            case "mode":
                Mode = string.Equals(value.Trim(), "EN", StringComparison.OrdinalIgnoreCase) ? "EN" : "ZH";
                break;
            case "rect":
                string rect = value.Replace(" ", "");
                // 旧版本不认识 ${selectionPosition}，会原样传来；忽略即可。
                Rect = RectPattern.IsMatch(rect) ? rect : "";
                break;
            case "page":
                int page;
                Page = int.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out page) && page > 0 ? page : 0;
                break;
            case "title":
                Title = value.Trim();
                break;
            case "text":
                Text = value;
                break;
        }
    }

    private void Finish()
    {
        Text = (Text ?? "").Replace("\0", "").Trim();
        if (Text.Length == 0) throw new ArgumentException("No text was selected.");
        if (Title.Length > 200) Title = Title.Substring(0, 200);
    }

    private static int FindParameter(string query, string name)
    {
        string marker = name + "=";
        if (query.StartsWith(marker, StringComparison.OrdinalIgnoreCase)) return 0;
        int index = query.IndexOf("&" + marker, StringComparison.OrdinalIgnoreCase);
        return index >= 0 ? index + 1 : -1;
    }

    private static string Decode(string value)
    {
        try { return Uri.UnescapeDataString(value); }
        catch { return value; }
    }

    private static string SafeFileName(string path)
    {
        string clean = (path ?? "").Trim().Trim('"');
        int slash = Math.Max(clean.LastIndexOf('\\'), clean.LastIndexOf('/'));
        return slash >= 0 ? clean.Substring(slash + 1) : clean;
    }
}

internal sealed class LauncherConfig
{
    public string ExtensionId;
    public string ProfileDirectory;
    public string ChromePath;

    public static LauncherConfig Load(string path)
    {
        if (!File.Exists(path))
        {
            throw new FileNotFoundException("Launcher configuration is missing. Run Install-WordExplainer.cmd first.", path);
        }
        string json = File.ReadAllText(path, Encoding.UTF8);
        LauncherConfig config = new LauncherConfig();
        config.ExtensionId = ReadJsonString(json, "extensionId");
        config.ProfileDirectory = ReadJsonString(json, "profileDirectory");
        config.ChromePath = ReadJsonString(json, "chromePath");
        if (config.ExtensionId == null || !Regex.IsMatch(config.ExtensionId, "^[a-p]{32}$"))
        {
            throw new InvalidDataException("The configured Chrome extension ID is invalid. Run Install-WordExplainer.cmd again.");
        }
        if (string.IsNullOrWhiteSpace(config.ProfileDirectory))
        {
            throw new InvalidDataException("The configured Chrome profile is invalid. Run Install-WordExplainer.cmd again.");
        }
        return config;
    }

    public string FindChrome()
    {
        List<string> candidates = new List<string>();
        if (!string.IsNullOrEmpty(ChromePath)) candidates.Add(ChromePath);
        foreach (string root in new string[] {
            Environment.GetEnvironmentVariable("ProgramFiles"),
            Environment.GetEnvironmentVariable("ProgramFiles(x86)"),
            Environment.GetEnvironmentVariable("LOCALAPPDATA") })
        {
            if (!string.IsNullOrEmpty(root)) candidates.Add(Path.Combine(root, @"Google\Chrome\Application\chrome.exe"));
        }
        foreach (string root in new string[] {
            Environment.GetEnvironmentVariable("ProgramFiles(x86)"),
            Environment.GetEnvironmentVariable("ProgramFiles") })
        {
            if (!string.IsNullOrEmpty(root)) candidates.Add(Path.Combine(root, @"Microsoft\Edge\Application\msedge.exe"));
        }
        foreach (string candidate in candidates)
        {
            if (File.Exists(candidate)) return candidate;
        }
        throw new FileNotFoundException("Neither Google Chrome nor Microsoft Edge was found. Run Install-WordExplainer.cmd again.");
    }

    // config.json 由安装脚本的 ConvertTo-Json 生成，只含几个字符串字段。
    internal static string ReadJsonString(string json, string key)
    {
        Match match = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
        if (!match.Success) return null;
        string raw = match.Groups[1].Value;
        StringBuilder result = new StringBuilder();
        for (int i = 0; i < raw.Length; i++)
        {
            char c = raw[i];
            if (c != '\\' || i + 1 >= raw.Length) { result.Append(c); continue; }
            char next = raw[++i];
            switch (next)
            {
                case 'n': result.Append('\n'); break;
                case 'r': result.Append('\r'); break;
                case 't': result.Append('\t'); break;
                case 'b': result.Append('\b'); break;
                case 'f': result.Append('\f'); break;
                case 'u':
                    if (i + 4 < raw.Length)
                    {
                        result.Append((char)int.Parse(raw.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                        i += 4;
                    }
                    break;
                default: result.Append(next); break;
            }
        }
        return result.ToString();
    }
}
