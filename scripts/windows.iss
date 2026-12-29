[Setup]
AppId=ZlibraryNo.Desktop
AppName=ZlibraryNo
AppVersion={#AppVersion}
VersionInfoVersion={#AppVersion}.0
VersionInfoProductVersion={#AppVersion}.0
VersionInfoProductTextVersion={#AppVersion}
AppPublisher=ZlibraryNo
DefaultDirName={localappdata}\Programs\ZlibraryNo
DisableDirPage=no
UsePreviousAppDir=yes
AllowRootDirectory=no
AllowNetworkDrive=no
AllowUNCPath=no
DirExistsWarning=no
DisableProgramGroupPage=yes
AllowNoIcons=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
SetupIconFile=..\desktop\app-icon.ico
UninstallDisplayIcon={app}\app.ico
OutputBaseFilename=Z-Library-Setup
Compression=lzma2/fast
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
ChangesAssociations=no
SetupMutex=ZlibraryNoSetup

[Files]
Source: "{#Payload}\*"; DestDir: "{app}\program"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\desktop\app-icon.ico"; DestDir: "{app}"; DestName: "app.ico"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\ZlibraryNo"; Filename: "{app}\program\Z-Library.exe"; AppUserModelID: "com.squirrel.zlibrary_local_library.Z-Library"; Check: not WizardNoIcons
Name: "{userdesktop}\ZlibraryNo"; Filename: "{app}\program\Z-Library.exe"; AppUserModelID: "com.squirrel.zlibrary_local_library.Z-Library"; Check: not WizardNoIcons

[Run]
Filename: "{app}\program\Z-Library.exe"; Description: "启动 ZlibraryNo"; Flags: nowait postinstall skipifsilent

[Messages]
SetupAppTitle=安装程序
SetupWindowTitle=安装 %1
UninstallAppTitle=卸载程序
UninstallAppFullTitle=卸载 %1
ConfirmTitle=确认
ErrorTitle=错误
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonInstall=安装(&I)
ButtonCancel=取消
ButtonOK=确定
ButtonFinish=完成
ButtonYes=是(&Y)
ButtonNo=否(&N)
ButtonBrowse=浏览...
ButtonWizardBrowse=浏览(&B)...
ButtonNewFolder=新建文件夹
NewFolderName=新建文件夹
BrowseDialogTitle=选择安装文件夹
BrowseDialogLabel=选择文件夹后点击「确定」。
WizardSelectDir=选择安装位置
SelectDirDesc=将 [name] 安装到哪里？
SelectDirLabel3=选择程序安装文件夹。书库、账号设置和下载目录保持不变。
SelectDirBrowseLabel=点击「浏览」选择其他磁盘，或直接输入路径，例如 D:\Apps\ZlibraryNo。
DiskSpaceGBLabel=安装至少需要 [gb] GB 可用空间。
DiskSpaceMBLabel=安装至少需要 [mb] MB 可用空间。
CannotInstallToNetworkDrive=请选择本机磁盘。
CannotInstallToUNCPath=请选择本机磁盘。
InvalidPath=请输入包含盘符的完整路径，例如 D:\Apps\ZlibraryNo。
InvalidDirName=文件夹名称无效。
DirNameTooLong=安装路径过长，请选择更短的路径。
DiskSpaceWarningTitle=磁盘空间不足
DiskSpaceWarning=安装需要 %1 KB，所选磁盘只有 %2 KB。仍要继续吗？
WizardReady=准备安装
ReadyLabel1=请确认 [name] 的安装位置。
ReadyLabel2a=点击「安装」继续，或点击「上一步」修改安装位置。
ReadyLabel2b=点击「安装」继续。
ReadyMemoDir=安装位置
WizardPreparing=正在准备安装
PreparingDesc=正在准备安装 [name]。
WizardInstalling=正在安装
InstallingLabel=正在安装 [name]，请稍候。
StatusClosingApplications=正在关闭程序...
StatusCreateDirs=正在创建文件夹...
StatusExtractFiles=正在解压文件...
StatusCreateIcons=正在创建快捷方式...
StatusSavingUninstall=正在保存卸载信息...
StatusRunProgram=正在完成安装...
StatusRollback=正在回退安装...
FinishedHeadingLabel=[name] 已安装
FinishedLabel=安装完成。可通过开始菜单或桌面快捷方式打开 [name]。
FinishedLabelNoIcons=安装完成。
ClickFinish=点击「完成」退出安装程序。
ExitSetupTitle=退出安装
ExitSetupMessage=安装尚未完成。确定退出吗？
ConfirmUninstall=确认卸载 %1 吗？保留书库、下载文件和个人设置。
WizardUninstalling=正在卸载
UninstallStatusLabel=正在卸载 %1，请稍候。
StatusUninstalling=正在卸载 %1...
UninstalledAll=已成功卸载 %1。
UninstalledMost=已卸载 %1，部分文件仍保留在安装目录中。

[Code]
procedure InitializeWizard;
begin
  if FileExists(ExpandConstant('{localappdata}\zlibrary_local_library\Update.exe')) then
    WizardForm.SelectDirLabel.Caption := '检测到旧版 Z-Library。新版独立安装并沿用原书库和设置，确认可用后可卸载旧版。';
end;

function CheckDestination: String;
var
  Dest, OldDir, Legacy: String;
  Entry: TFindRec;
begin
  Result := '';
  Dest := AddBackslash(ExpandFileName(WizardDirValue));
  Legacy := ExpandConstant('{localappdata}\zlibrary_local_library\');
  if (Length(Dest) <= 3) or (Pos(Uppercase(Legacy), Uppercase(Dest)) = 1) then begin
    Result := '请选择独立的程序文件夹，不能使用磁盘根目录或旧版安装目录。';
    exit;
  end;
  if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\ZlibraryNo.Desktop_is1',
      'InstallLocation', OldDir) and (OldDir <> '') and FileExists(AddBackslash(OldDir) + 'unins000.exe') then begin
    if CompareText(Dest, AddBackslash(OldDir)) <> 0 then
      Result := '升级请沿用原安装位置。若要换盘，请先卸载原程序，再重新选择安装位置。书库和设置会保留。';
    exit;
  end;
  if FindFirst(Dest + '*', Entry) then begin
    try
      repeat
        if (Entry.Name <> '.') and (Entry.Name <> '..') then begin
          Result := '此文件夹已有文件。请选择空文件夹，或在路径末尾添加 \ZlibraryNo。';
          exit;
        end;
      until not FindNext(Entry);
    finally
      FindClose(Entry);
    end;
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Reason: String;
begin
  Result := True;
  { Silent setup simulates Next. Let PrepareToInstall report a blocked directory
    with exit code 7 instead of aborting wizard initialization with code 1. }
  if (CurPageID = wpSelectDir) and not WizardSilent then begin
    Reason := CheckDestination;
    Result := Reason = '';
    if not Result then SuppressibleMsgBox(Reason, mbError, MB_OK, IDOK);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := CheckDestination;
end;
