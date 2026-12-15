using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Diagnostics;
using System.Windows.Forms;

[assembly: AssemblyVersion("1.1.0.0")]
[assembly: AssemblyProduct("AgentMeter Setup")]
static class Setup {
    const string title="AgentMeter 1.1.0 설치";
    [STAThread] static int Main(string[] args) {
        Application.EnableVisualStyles();
        try {
            string home=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"AgentMeter");
            string folder=Path.Combine(home,"app-1.1.0");
            string exe=Path.Combine(folder,"AgentMeter.exe");
            string shortcut=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),"AgentMeter.lnk");
            bool only=args.Length==1 && args[0]=="--install-only";
            if(!only && MessageBox.Show("이 PC의 현재 사용자에게 AgentMeter를 설치하고 바탕 화면에 바로가기를 만듭니다.\n\n"+folder+"\n\n처음 열 때 Codex 프로젝트를 선택하세요. 앱을 닫으면 관측도 종료됩니다.",title,MessageBoxButtons.OKCancel,MessageBoxIcon.Information)!=DialogResult.OK)return 1;
            dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic link=shell.CreateShortcut(shortcut);
            if(File.Exists(shortcut) && !string.Equals(Path.GetDirectoryName(Path.GetDirectoryName((string)link.TargetPath)),home,StringComparison.OrdinalIgnoreCase))
                throw new IOException("바탕 화면에 같은 이름의 다른 바로가기가 있습니다. 이름을 변경한 뒤 다시 설치하세요.");
            Directory.CreateDirectory(home);
            if(!File.Exists(exe)){
                var stage=Path.Combine(home,"install-"+Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(stage);
                using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("app.zip"))
                using(var archive=new ZipArchive(stream,ZipArchiveMode.Read))archive.ExtractToDirectory(stage);
                if(!File.Exists(Path.Combine(stage,"AgentMeter.exe")))throw new IOException("설치 파일이 손상되었습니다.");
                Directory.Move(stage,folder);
            }
            link.TargetPath=exe;
            link.WorkingDirectory=folder;
            link.IconLocation=exe+",0";
            link.Description="AgentMeter · Codex 작업과 사용량 관측";
            link.Save();
            if(!only)Process.Start(exe);
            return 0;
        }catch(Exception e){
            if(args.Length==0)MessageBox.Show(e.Message,title,MessageBoxButtons.OK,MessageBoxIcon.Error);
            else Console.Error.WriteLine(e.Message);
            return 2;
        }
    }
}
