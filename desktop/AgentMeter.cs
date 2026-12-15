using System;
using System.IO;
using System.Drawing;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Reflection.AssemblyVersion("1.2.0.0")]
[assembly: System.Reflection.AssemblyProduct("AgentMeter")]
sealed class AgentMeter : Form {
    readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    readonly string home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"AgentMeter");
    readonly WebView2 browser = new WebView2();
    readonly Label message = new Label { Dock=DockStyle.Fill, TextAlign=ContentAlignment.MiddleCenter, Text="관측 화면을 준비하는 중입니다." };
    readonly bool demo;
    Process service;
    bool closing;

    [STAThread] static void Main(string[] args) {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool demo=Array.IndexOf(args,"--demo")>=0;
        bool created;
        using(var mutex=new Mutex(true,@"Local\AgentMeter.Window."+(demo?"demo":"live"),out created)) {
            if(!created){MessageBox.Show("이미 실행 중입니다. 작업 표시줄에서 AgentMeter를 선택하세요.","AgentMeter");return;}
            using(var window=new AgentMeter(demo)) Application.Run(window);
        }
    }
    AgentMeter(bool sample) {
        demo=sample;
        WindowState=FormWindowState.Normal;
        Text=demo?"AgentMeter · 예시 데이터":"AgentMeter · 내 Codex 작업";
        StartPosition=FormStartPosition.CenterScreen;
        Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        MinimumSize=new Size(760,560);
        var area=Screen.PrimaryScreen.WorkingArea;
        Size=new Size(Math.Min(1370,area.Width),Math.Min(925,area.Height));
        Font=new Font("Malgun Gothic",10);
        BackColor=Color.FromArgb(244,247,250);
        Controls.Add(message);
        Shown+=Start;
        FormClosing+=(s,e)=>{closing=true;};
        FormClosed+=(s,e)=>{
            browser.Dispose();
            if(service==null)return;
            try {
                service.StandardInput.Close();
                if(!service.WaitForExit(7000))service.Kill();
            } catch(InvalidOperationException){} finally {service.Dispose();}
        };
    }
    string ChooseProject() {
        string config=Path.Combine(home,"project.txt");
        if(File.Exists(config)){
            var previous=File.ReadAllText(config).Trim();
            if(Directory.Exists(previous))return previous;
        }
        using(var picker=new FolderBrowserDialog()){
            picker.Description="Codex에서 작업하는 프로젝트 폴더를 선택하세요. 요청과 활동 기록을 이 PC에 저장합니다. 취소하면 예시 화면을 선택할 수 있습니다.";
            picker.ShowNewFolderButton=false;
            if(picker.ShowDialog(this)!=DialogResult.OK)return null;
            File.WriteAllText(config,picker.SelectedPath);
            return picker.SelectedPath;
        }
    }
    async Task<string> StartService(string workspace) {
        var start=new ProcessStartInfo(Path.Combine(root,"node.exe"),demo?"scripts/serve-observation-demo.ts --run":"apps/service/src/main.ts"){
            UseShellExecute=false,WorkingDirectory=root,CreateNoWindow=true,RedirectStandardInput=true,
            RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8,StandardErrorEncoding=Encoding.UTF8
        };
        start.EnvironmentVariables.Remove("NODE_OPTIONS");
        start.EnvironmentVariables.Remove("AGENTMETER_CONTROL_SOCKET");
        start.EnvironmentVariables["AGENTMETER_PORT"]="0";
        start.EnvironmentVariables["AGENTMETER_DESKTOP"]="1";
        start.EnvironmentVariables["AGENTMETER_DATA_DIR"]=Path.Combine(home,"data");
        if(!demo)start.EnvironmentVariables["AGENTMETER_WORKSPACE"]=workspace;
        var ready=new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        service=new Process {StartInfo=start,EnableRaisingEvents=true};
        string detail="";
        service.OutputDataReceived+=(s,e)=>{
            var m=Regex.Match(e.Data??"", @"http://127\.0\.0\.1:\d{1,5}\b");
            if(m.Success)ready.TrySetResult(m.Value);
        };
        service.ErrorDataReceived+=(s,e)=>{if(e.Data!=null && e.Data.Contains("Error:"))detail=e.Data;};
        service.Exited+=(s,e)=>{
            if(closing)return;
            if(ready.TrySetException(new Exception("관측 서비스를 시작하지 못했습니다. "+detail)))return;
            try {BeginInvoke((Action)(()=>{if(!closing){MessageBox.Show(this,"관측 서비스가 종료됐습니다. 앱을 다시 열어 주세요. "+detail,Text);Close();}}));}
            catch(InvalidOperationException){}
        };
        service.Start();
        service.BeginOutputReadLine();service.BeginErrorReadLine();
        if(await Task.WhenAny(ready.Task,Task.Delay(60000))!=ready.Task)throw new TimeoutException("관측 서비스 시작 시간이 초과됐습니다.");
        return await ready.Task;
    }
    async void Start(object sender, EventArgs e) {
        try{
            if(WindowState==FormWindowState.Minimized)WindowState=FormWindowState.Normal;
            Directory.CreateDirectory(home);
            var workspace=demo?null:ChooseProject();
            if(!demo && workspace==null) {
                if(MessageBox.Show(this,"개인 기록 없이 예시 화면을 볼까요?","AgentMeter",MessageBoxButtons.YesNo)==DialogResult.Yes)
                    Process.Start(Application.ExecutablePath,"--demo");
                Close();return;
            }
            if(WindowState==FormWindowState.Minimized)WindowState=FormWindowState.Normal;
            var origin=await StartService(workspace);
            if(closing)return;
            browser.Dock=DockStyle.Fill;
            Controls.Add(browser);
            var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(home,demo?"view-demo":"view"));
            if(closing)return;
            await browser.EnsureCoreWebView2Async(env);
            if(closing)return;
            var core=browser.CoreWebView2;
            core.Settings.AreHostObjectsAllowed=false;
            core.Settings.IsWebMessageEnabled=false;
            core.Settings.AreDefaultContextMenusEnabled=false;
            core.NavigationStarting+=(s,a)=>{ if(!a.Uri.StartsWith(origin+"/",StringComparison.Ordinal))a.Cancel=true; };
            core.NewWindowRequested+=(s,a)=>{a.Handled=true;};
            core.PermissionRequested+=(s,a)=>{a.State=CoreWebView2PermissionState.Deny;};
            core.NavigationCompleted+=(s,a)=>{
                if(!a.IsSuccess){message.Text="로컬 화면을 불러오지 못했습니다. 앱을 다시 열어 주세요.";message.BringToFront();}
                else browser.BringToFront();
            };
            core.DocumentTitleChanged+=(s,a)=>{
                string status=core.DocumentTitle;
                if(status.StartsWith("AgentMeter · "))Text=status+(demo?" · 예시 데이터":"");
            };
            core.Navigate(origin+"/");
        } catch(Exception ex){
            if(!closing){MessageBox.Show(this,ex.Message+"\nWindows용 Microsoft Edge WebView2 Runtime 설치 상태도 확인하세요.",Text,MessageBoxButtons.OK,MessageBoxIcon.Error);Close();}
        }
    }
}
