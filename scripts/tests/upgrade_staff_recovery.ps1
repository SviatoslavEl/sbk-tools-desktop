# Windows PowerShell 5.1. Loaded only by upgrade_staff_input.ps1 after its CI/
# process checks. All recovery, owner and file writes target disposable copies.
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or !$env:RUNNER_TEMP -or
    $copy -ne (Join-Path $env:RUNNER_TEMP 'qa-upgrade\StaffInput') -or !('StaffInput' -as [type])) {
    throw 'Required: isolated StaffInput harness'
}

function Test-StaffRecoveryData([string]$Case,[string]$Step) {
    python -I (Join-Path $PSScriptRoot 'upgrade_staff_recovery.py') $Case $Step
    if ($LASTEXITCODE -ne 0) { throw "Database or attachment verification failed for $Case $Step" }
}
function Start-StaffRecoveryPair([ValidateSet('Recovery','Upload')][string]$Case) {
    $oldData = $env:SBK_TOOLS_WORKSPACE
    $oldProfile = $env:WEBVIEW2_USER_DATA_FOLDER
    try {
        $box = Join-Path $copy $Case
        $env:SBK_TOOLS_WORKSPACE = Join-Path $box 'ProductData'
        $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $box 'BrowserProfile'
        Test-StaffRecoveryData $Case prepare
        $before = $failures.Count
        Start-StaffInputTest $Case
        if ($failures.Count -eq $before) {
            Test-StaffRecoveryData $Case saved
            Start-StaffInputTest ($Case + 'Restart')
            Test-StaffRecoveryData $Case restart
            if ($Case -eq 'Upload' -and $failures.Count -eq $before) {
                Start-StaffInputTest 'UploadDate'
                if ($failures.Count -eq $before) {
                    Test-StaffRecoveryData 'Upload' dateSaved
                    Start-StaffInputTest 'UploadDateRestart'
                    Test-StaffRecoveryData 'Upload' dateRestart
                }
            }
        } else {
            Write-Warning "Staff $Case failed before completing the cycle. No restart credited."
        }
    } catch {
        $issue = "Staff $Case verification failed at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)"
        Write-Warning $issue
        $failures.Add($issue)
    } finally {
        $env:SBK_TOOLS_WORKSPACE = $oldData
        $env:WEBVIEW2_USER_DATA_FOLDER = $oldProfile
    }
    if (Get-Process -Name 'SBK-Tools-Fast' -ErrorAction SilentlyContinue) {
        throw 'BLOCKED: app still running after staff check'
    }
}
function Wait-StaffState([string]$Label,$Kind=$button,[bool]$Enabled=$true,[int]$Seconds=15) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty,$Label)
    if ($Kind) {
        $filter = [Windows.Automation.AndCondition]::new($filter,
            [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty,$Kind))
    }
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id -or $app.Path -ne $program) {
            throw 'Lost recovery test application'
        }
        try {
            $item = $window.FindFirst($scope,$filter)
            if ($item -and $item.Current.IsEnabled -eq $Enabled) { return $item }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 120
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
    $last = if (!$item) { 'absent' } else { "enabled=$($item.Current.IsEnabled), offscreen=$($item.Current.IsOffscreen)" }
    throw "Timeout for $Label (enabled=$Enabled, last state=$last)"
}
function Set-StaffOwnerField([ValidateSet('Новый пароль владельца','Повторите пароль владельца','Пароль владельца для отключения')][string]$Label) {
    if ($env:SBK_TOOLS_WORKSPACE -ne (Join-Path $copy 'Recovery\ProductData') -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $copy 'Recovery\BrowserProfile') -or
        $temporarySecret -cnotmatch '^[0-9a-f]{32}$') { throw 'Expected a separate owner test profile' }
    Focus-StaffInput $Label $edit
    $item = Get-StaffTestNode $Label $edit
    Assert-StaffInputWindow
    if (!$item.Current.IsEnabled -or !$item.Current.HasKeyboardFocus -or !$item.Current.IsPassword) {
        throw 'No verified masked field in the isolated application'
    }
    [Windows.Forms.SendKeys]::SendWait($temporarySecret)
    Start-Sleep -Milliseconds 180
}
function Set-StaffTemporaryOwner {
    Invoke-StaffTestNode 'Настройки'
    $null = Get-StaffTestNode $env:SBK_TOOLS_WORKSPACE
    $null = Get-StaffTestNode 'Режим редактора. Открыть настройки доступа' $button
    Invoke-StaffTestNode 'Администрирование сетевой папки' $button
    Set-StaffOwnerField 'Новый пароль владельца'
    Set-StaffOwnerField 'Повторите пароль владельца'
    (Get-StaffTestValue 'Подтверждение: введите НАЗНАЧИТЬ ВЛАДЕЛЬЦА').SetValue('НАЗНАЧИТЬ ВЛАДЕЛЬЦА')
    $null = Wait-StaffState 'Настроить владельца'
    $null = Get-StaffTestNode $env:SBK_TOOLS_WORKSPACE
    Invoke-StaffTestNode 'Настроить владельца' $button
    $null = Wait-StaffState 'Пароль владельца для отключения' $edit $true 25
    Invoke-StaffTestNode 'Кадры'
    $null = Get-StaffTestNode $open $button
    Write-Host 'PASS staff Recovery private disposable owner set through Settings'
}
function Show-StaffDiagnostics {
    $null = Get-StaffTestNode $close $button
    $diagnostics = 'Связь и диагностика'
    $dialog = 'Закрыть окно «Связь и диагностика»'
    Get-StaffTestNode $dialog $button -Gone
    Invoke-StaffTestNode $diagnostics $button
    $null = Get-StaffTestNode $dialog $button
}
function Hide-StaffDiagnostics {
    $dialog = 'Закрыть окно «Связь и диагностика»'
    Invoke-StaffTestNode $dialog $button
    Get-StaffTestNode $dialog $button -Gone
    $null = Get-StaffTestNode $close $button
}
function Assert-StaffDraftAccess([ValidateSet('paused','viewer','regained')][string]$State) {
    $text = 'Редактирование недоступно. Введённые данные сохранены в открытой форме; не закрывайте её, если хотите продолжить после возврата доступа.'
    $null = Wait-StaffState $close
    $null = Get-StaffTestNode 'Есть несохранённые изменения'
    if ($State -eq 'paused') {
        # The workspace boundary sets inert during a network pause. In WebView2,
        # inert controls leave the accessibility tree. Read back the grade as
        # soon as the ordinary viewer can see it again, before editor login.
        $null = Get-StaffTestNode $text
        Get-StaffTestNode 'Сохранить карточку' $button -Gone
        Get-StaffTestNode 'Грейд' $edit -Gone
        $null = Wait-StaffState $close
        Test-StaffRecoveryData 'Recovery' paused
        Write-Host 'PASS staff Recovery paused dirty drawer remains open with warning, grade and Save absent from UIA'
        return
    }
    $enabled = $State -eq 'regained'
    $null = Wait-StaffState 'Сохранить карточку' $button $enabled
    $null = Wait-StaffState 'Грейд' $edit $enabled
    Assert-StaffField 'Грейд' 'Контроль 3'
    if (!$enabled) {
        $null = Get-StaffTestNode $text
    } else {
        Get-StaffTestNode $text -Gone
        if ((Get-StaffTestValue 'Грейд').Current.IsReadOnly) { throw 'Grade is still read-only' }
    }
    Test-StaffRecoveryData 'Recovery' $State
    Write-Host "PASS staff Recovery $State unsaved grade preserved, field and Save enabled=$enabled"
}
function Save-StaffCheckedCard([string]$Case) {
    $submit = Wait-StaffState 'Сохранить карточку'
    $action = $submit.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    Assert-StaffInputWindow
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $action.Invoke()
    Get-StaffTestNode $close $button -Gone
    Get-StaffTestNode 'Сохранить карточку' $button -Gone
    $elapsed = $watch.ElapsedMilliseconds
    Write-Host "Staff $Case local copy Save to drawer close including UIA polling=$elapsed ms (not SMB)"
}
function Test-StaffRecovery {
    $temporarySecret = [guid]::NewGuid().ToString('N')
    try {
        Set-StaffTemporaryOwner
        Invoke-StaffTestNode $open $button
        Assert-StaffField 'Грейд' 'Контроль 2'
        (Get-StaffTestValue 'Грейд').SetValue('Контроль 3')
        Start-Sleep -Milliseconds 200
        Assert-StaffField 'Грейд' 'Контроль 3'
        Show-StaffDiagnostics
        Set-StaffOwnerField 'Пароль владельца для отключения'
        $null = Wait-StaffState 'Отключить связь на этом компьютере'
        Invoke-StaffTestNode 'Отключить связь на этом компьютере' $button
        $null = Wait-StaffState 'Подключить в режиме просмотра' $button $true 45
        $null = Get-StaffTestNode 'Отключено на этом компьютере'
        Hide-StaffDiagnostics
        Assert-StaffDraftAccess paused

        Show-StaffDiagnostics
        Invoke-StaffTestNode 'Подключить в режиме просмотра' $button
        $null = Wait-StaffState 'Войти в обычный режим редактора' $button $true 35
        $null = Get-StaffTestNode 'Подключение восстановлено в режиме просмотра. Для редактирования потребуется отдельный обычный вход.'
        Hide-StaffDiagnostics
        Assert-StaffDraftAccess viewer

        Show-StaffDiagnostics
        Invoke-StaffTestNode 'Вернуться к редактированию' $button
        $null = Wait-StaffState 'Войти в обычный режим редактора'
        Invoke-StaffTestNode 'Войти в обычный режим редактора' $button
        $null = Get-StaffTestNode 'Режим редактора активен'
        Hide-StaffDiagnostics
        Assert-StaffDraftAccess regained
        Save-StaffCheckedCard 'Recovery'
        $null = Wait-StaffState $open
        Invoke-StaffTestNode $open $button
        Assert-StaffField 'Грейд' 'Контроль 3'
        Invoke-StaffTestNode $close $button
        Get-StaffTestNode $close $button -Gone
        Write-Host 'PASS staff Recovery explicit Save then updated grade on reopen'
    } finally {
        $temporarySecret = $null
    }
}
function Test-StaffRecoveryRestart {
    Invoke-StaffTestNode $open $button
    Assert-StaffField 'Грейд' 'Контроль 3'
    Invoke-StaffTestNode 'Все файлы' $button
    $null = Get-StaffTestNode 'qa-proof.txt'
    Invoke-StaffTestNode $close $button
    Get-StaffTestNode $close $button -Gone
    Write-Host 'PASS staff Recovery restart confirmed new grade and original file name in installed card'
}

function Assert-StaffRetryMessage([bool]$Expected) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $textFilter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Text)
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id) { throw 'Lost attachment test window' }
        $labels = $window.FindAll($scope,$textFilter) | ForEach-Object { $_.Current.Name }
        $text = $labels -join ' '
        $size = $text.Contains('Размер вложения должен быть больше нуля')
        $failed = $text.Contains('Не удалось прикрепить файл')
        if ($size -eq $Expected -and $failed -eq $Expected) { return }
        Start-Sleep -Milliseconds 150
    } while ($clock.ElapsedMilliseconds -lt 6000)
    throw "Attachment error message mismatch (expected=$Expected)"
}
function Select-StaffRetryFile([string]$Name) {
    $path = Join-Path $copy ('Upload\' + $Name)
    $null = Wait-StaffState 'Заменить файл'
    Invoke-StaffTestNode 'Заменить файл' $button
    Invoke-UpgradeFileDialog -Child $app.Id -Handle $handle -Title 'Выберите подтверждающий документ' -Action Open -Path $path
}
function Test-StaffUpload {
    $name = 'Проверка 2.1.PnG'
    $hash = (Get-FileHash -LiteralPath (Join-Path $copy ('Upload\' + $name)) -Algorithm SHA256).Hash
    Invoke-StaffTestNode 'Сертификаты'
    Invoke-StaffTestNode 'Контрольный документ' $button
    Select-StaffRetryFile 'Пустой тест.png'
    Assert-StaffRetryMessage $true
    Assert-StaffStaging
    Write-Host 'PASS staff Upload empty PNG rejected and no staging'
    Select-StaffRetryFile $name
    Assert-StaffStaging $hash
    $null = Wait-StaffState 'Заменить файл'
    Assert-StaffRetryMessage $false
    $staging = Join-Path $env:SBK_TOOLS_WORKSPACE 'attachment-staging\staff'
    $first = @(Get-ChildItem -LiteralPath $staging -File -Recurse)
    if ($first.Count -ne 1) { throw 'Expected exactly one successful replacement after empty PNG' }
    Write-Host 'PASS staff Upload retry in same card, SHA256 matched and stale error cleared'
    Select-StaffRetryFile $name
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        $fresh = @(Get-ChildItem -LiteralPath $staging -File -Recurse | Where-Object {
            $_.FullName -ne $first[0].FullName -and $_.Extension -eq '.png'
        })
        if ($fresh.Count -gt 0) { break }
        Start-Sleep -Milliseconds 120
    } while ($watch.ElapsedMilliseconds -lt 6000)
    if ($fresh.Count -ne 1 -or (Get-FileHash -LiteralPath $fresh[0].FullName -Algorithm SHA256).Hash -cne $hash) {
        throw 'Second selection did not produce the expected staged file'
    }
    $null = Wait-StaffState 'Все файлы'
    Invoke-StaffTestNode 'Все файлы' $button
    $null = Get-StaffTestNode $name
    Get-StaffTestNode 'qa-proof.txt' -Gone
    Assert-StaffRetryMessage $false
    Save-StaffCheckedCard 'Upload'
    Assert-StaffStaging
    $committed = Join-Path $env:SBK_TOOLS_WORKSPACE ('attachments\staff\00000000-0000-4000-8000-000000000075\' + $fresh[0].Name)
    if ((Get-FileHash -LiteralPath $committed -Algorithm SHA256).Hash -cne $hash) {
        throw 'The most recent staged file was not committed'
    }
    Write-Host 'PASS staff Upload same PNG selected twice, latest chosen file committed and staging cleared'
}
function Test-StaffUploadRestart {
    Invoke-StaffTestNode $open $button
    Assert-StaffField 'Грейд' 'Контроль 2'
    Invoke-StaffTestNode 'Все файлы' $button
    $null = Get-StaffTestNode 'Проверка 2.1.PnG'
    Get-StaffTestNode 'qa-proof.txt' -Gone
    Invoke-StaffTestNode $close $button
    Get-StaffTestNode $close $button -Gone
    Write-Host 'PASS staff Upload restart shows the committed replacement and unchanged grade'
}

function Assert-StaffCertificateRow([bool]$Cleared) {
    # WebView2 can expose the whole <td> instead of separate names for its
    # issue date, expiry and status. This isolated registry has one certificate.
    if ($env:SBK_TOOLS_WORKSPACE -ne (Join-Path $copy 'Upload\ProductData') -or
        $env:WEBVIEW2_USER_DATA_FOLDER -ne (Join-Path $copy 'Upload\BrowserProfile')) {
        throw 'Expected the isolated certificate profile'
    }
    $null = Wait-StaffState 'Контрольный документ'
    Get-StaffTestNode $close $button -Gone
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $detail = ''
    do {
        if ($app.HasExited -or $window.Current.ProcessId -ne $app.Id -or $app.Path -ne $program) {
            throw 'Lost certificate test application'
        }
        try {
            $nodes = $window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
            $count = 0
            $names = foreach ($node in $nodes) {
                $info = $node.Current
                if ($info.ControlType -eq $button -and $info.Name -ceq 'Контрольный документ') { $count++ }
                if ($info.Name) { $info.Name }
            }
            $text = ($names -join ' ') -replace '\s+', ' '
            $issued = $text.Contains('01.01.2026')
            $file = $text.Contains('Проверка 2.1.PnG')
            $oldDate = $text.Contains('01.01.2029')
            $unknown = $text.Contains('Срок неизвестен')
            $owner = $text.Contains('Учебная карточка обновления')
            if ($count -eq 1 -and $issued -and $file -and $owner -and
                ($oldDate -ne $Cleared) -and ($unknown -eq $Cleared)) {
                Write-Host "PASS staff Upload certificate row count=1 issued=01.01.2026 PNG present, expiry2029=$oldDate unknown=$unknown"
                return
            }
            $detail = "buttons=$count owner=$owner file=$file issued=$issued expiry2029=$oldDate unknown=$unknown"
            $samples = @($names | Where-Object { $_ -match '2026|2029|неизвестен|\.PnG' } | Select-Object -Unique -First 8)
        } catch [Windows.Automation.ElementNotAvailableException] { }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt 9000)
    throw "Certificate row mismatch cleared=$Cleared $detail. Synthetic labels: $($samples -join ' | ')"
}
function Assert-StaffDateFilters([string]$Mode) {
    $file = 'Проверка 2.1.PnG'
    $label = 'Контрольный документ'
    $null = Get-StaffTestNode 'Действуют · 0'
    $null = Get-StaffTestNode 'Есть файл · 1'
    $null = Get-StaffTestNode 'Нет согласия · 1'
    $null = Get-StaffTestNode 'Готовы к заявке · 0'
    Assert-StaffCertificateRow $true
    (Get-StaffTestValue 'Поиск').SetValue('нетсовпадений96512')
    $null = Get-StaffTestNode 'Есть файл · 0'
    Get-StaffTestNode $label $button -Gone
    (Get-StaffTestValue 'Поиск').SetValue($label)
    $null = Wait-StaffState $label
    $null = Get-StaffTestNode 'Есть файл · 1'
    Assert-StaffField 'Поиск' $label
    Invoke-StaffTestNode 'Действуют · 0'
    $null = Wait-StaffState 'Показать все виды'
    Get-StaffTestNode $label $button -Gone
    Invoke-StaffTestNode 'Есть файл · 1'
    $null = Wait-StaffState $label
    Assert-StaffCertificateRow $true
    Get-StaffTestNode 'Показать все виды' -Gone
    Invoke-StaffTestNode $label $button
    $null = Wait-StaffState 'Указать дату: Срок действия'
    Get-StaffTestNode 'Очистить дату: Срок действия' $button -Gone
    Assert-StaffField 'Серия / номер' '001'
    Invoke-StaffTestNode 'Все файлы' $button
    $null = Get-StaffTestNode $file
    Invoke-StaffTestNode $close $button
    Get-StaffTestNode $close $button -Gone
    Write-Host "PASS staff Upload $Mode cleared expiry, unmatched and matched searches, active=0/file=1, old date absent and committed PNG retained"
}
function Test-StaffClearExpiry {
    $today = [datetime]::Today
    if ($today -lt [datetime]::new(2026,1,1) -or $today -gt [datetime]::new(2029,1,1)) {
        throw 'BLOCKED: fixture certificate is not current on this date'
    }
    Invoke-StaffTestNode 'Сертификаты'
    $null = Get-StaffTestNode 'Действуют · 1'
    Assert-StaffCertificateRow $false
    Invoke-StaffTestNode 'Контрольный документ' $button
    Assert-StaffField 'Серия / номер' '001'
    Invoke-StaffTestNode 'Очистить дату: Срок действия' $button
    $null = Wait-StaffState 'Указать дату: Срок действия'
    Save-StaffCheckedCard 'UploadDate'
    Assert-StaffDateFilters 'save'
}
function Test-StaffClearExpiryRestart {
    Invoke-StaffTestNode 'Сертификаты'
    Assert-StaffDateFilters 'restart'
}

# Sample a small patch around the exact control. Do not retain screenshots,
# send them anywhere, change the OS theme, or sample any other window.
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Globalization;

public sealed class StaffContrast {
    [StructLayout(LayoutKind.Sequential)] struct Pt { public int x,y; }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Pt point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,int kind);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h,out int pid);
    static void Check(IntPtr h,int child,int x,int y,int width,int height) {
        int pid;
        if(h==IntPtr.Zero || GetForegroundWindow()!=h || GetWindowThreadProcessId(h,out pid)==0 || child!=pid)
            throw new InvalidOperationException("Lost staff window during contrast sample");
        foreach(int px in new int[]{x,x+width/2,x+width-1})
            foreach(int py in new int[]{y,y+height/2,y+height-1})
                if(GetAncestor(WindowFromPoint(new Pt{x=px,y=py}),2)!=h)
                    throw new InvalidOperationException("BLOCKED: control clipped or obscured by another window");
    }
    const int pad=6;
    readonly int w,h,x,y;
    readonly int[,] rgb;
    public StaffContrast(IntPtr window,int child,int left,int top,int width,int height) {
        if(width<32 || height<18 || width>850 || height>90)
            throw new InvalidOperationException("Unexpected staff control size");
        x=left-pad; y=top-pad; w=width+2*pad; h=height+2*pad;
        Check(window,child,x,y,w,h);
        rgb=new int[w,h];
        using(var image=new Bitmap(w,h)) {
            using(var g=Graphics.FromImage(image)) g.CopyFromScreen(x,y,0,0,image.Size);
            Check(window,child,x,y,w,h);
            for(int i=0;i<w;i++) for(int j=0;j<h;j++) rgb[i,j]=image.GetPixel(i,j).ToArgb()&0xFFFFFF;
        }
    }
    static double Linear(int value) {
        double c=(value&255)/255.0;
        return c<=0.04045 ? c/12.92 : Math.Pow((c+0.055)/1.055,2.4);
    }
    static double Luminance(int value) {
        return 0.2126*Linear(value>>16)+0.7152*Linear(value>>8)+0.0722*Linear(value);
    }
    static double Ratio(int a,int b) {
        double first=Luminance(a)+0.05,second=Luminance(b)+0.05;
        return Math.Max(first,second)/Math.Min(first,second);
    }
    // Estimate rendered glyph contrast from the fifth strongest interior pixel
    // against the dominant fill. Exclude edges, outline, caret and corner radii.
    double TextRatio() {
        var counts=new Dictionary<int,int>();
        int background=0,max=0;
        for(int i=pad+6;i<w-pad-6;i++) for(int j=pad+4;j<h-pad-4;j++) {
            int color=rgb[i,j],n;
            counts.TryGetValue(color,out n);
            counts[color]=++n;
            if(n>max) { max=n; background=color; }
        }
        var ratios=new List<double>();
        foreach(var pair in counts) {
            double ratio=Ratio(background,pair.Key);
            for(int k=0;k<Math.Min(5,pair.Value);k++) ratios.Add(ratio);
        }
        ratios.Sort();
        return ratios[ratios.Count-5];
    }
    public string Verify(StaffContrast focus,StaffContrast restored) {
        if(x!=focus.x || y!=focus.y || w!=focus.w || h!=focus.h ||
           x!=restored.x || y!=restored.y || w!=restored.w || h!=restored.h)
            throw new InvalidOperationException("BLOCKED: control moved during keyboard traversal");
        int covered=0,all=0;
        double text=TextRatio();
        // Compare the same pixels before focus, during focus and after leaving.
        // Count only reversible changes outside the control on its straight sides.
        for(int side=0;side<4;side++) {
            int span=side<2 ? w : h;
            for(int n=pad+7;n<span-pad-7;n++) {
                all++;
                for(int d=1;d<=pad;d++) {
                    int i=side<2 ? n : (side==2 ? pad-d : w-pad+d-1);
                    int j=side>=2 ? n : (side==0 ? pad-d : h-pad+d-1);
                    if(Ratio(rgb[i,j],restored.rgb[i,j])<1.1 &&
                       Ratio(focus.rgb[i,j],rgb[i,j])>=3 && Ratio(focus.rgb[i,j],restored.rgb[i,j])>=3) {
                        covered++;
                        break;
                    }
                }
            }
        }
        string data=String.Format(CultureInfo.InvariantCulture,
            "size={0}x{1} interiorContrast={2:F2} reversibleFocus3to1={3}/{4}",w-2*pad,h-2*pad,text,covered,all);
        if(text<4.5 || all==0 || covered*4<all*3)
            throw new InvalidOperationException("Insufficient sampled contrast: "+data);
        return data;
    }
}
'@
function Get-StaffVisualPatch([string]$Label,$Kind) {
    $item = Get-StaffTestNode $Label $Kind
    if ($item.Current.IsOffscreen -or !$item.Current.IsEnabled) { throw "BLOCKED: $Label not visible and enabled" }
    $rect = $item.Current.BoundingRectangle
    Assert-StaffInputWindow
    return [StaffContrast]::new($handle,$app.Id,[int]$rect.X,[int]$rect.Y,[int]$rect.Width,[int]$rect.Height)
}
function Measure-StaffKeyboardFocus([string]$Mode,[string]$Anchor,[string]$Label,$Kind,[switch]$Reverse) {
    $forward = if ($Reverse) { 'BackTab' } else { 'Tab' }
    $back = if ($Reverse) { 'Tab' } else { 'BackTab' }
    Focus-StaffInput $Anchor $edit
    Assert-StaffFocus $Anchor $edit
    $before = Get-StaffVisualPatch $Label $Kind
    Send-StaffInput $Anchor $forward $edit
    Assert-StaffFocus $Label $Kind
    $focused = Get-StaffVisualPatch $Label $Kind
    Send-StaffInput $Label $back $Kind
    Assert-StaffFocus $Anchor $edit
    $restored = Get-StaffVisualPatch $Label $Kind
    $summary = $before.Verify($focused,$restored)
    $win = $window.Current.BoundingRectangle
    $dpi = [StaffInput]::GetDpiForWindow($handle)
    Write-Host "PASS staff contrast $Mode $Label $summary window=$([int]$win.Width)x$([int]$win.Height) dpi=$dpi highContrast=$([Windows.Forms.SystemInformation]::HighContrast)"
}
function Test-StaffContrast([string]$Mode) {
    if ($Mode -eq 'viewer') { Use-StaffInputMode 'viewer' }
    try {
        $pick = 'Подбор под закупку'
        Focus-StaffInput $pick $button
        Send-StaffInput $pick Enter $button
        try {
            Measure-StaffKeyboardFocus $Mode 'Навыки, специализация и требования' 'Сбросить всё' $button
        } catch {
            $issue = "Staff contrast $Mode picker: $($_.Exception.Message)"
            $failures.Add($issue)
            Write-Warning $issue
        } finally {
            $dismiss = 'Закрыть окно «Подбор кадров под закупку»'
            Invoke-StaffTestNode $dismiss $button
            Get-StaffTestNode $dismiss $button -Gone
        }
        if ($Mode -eq 'editor') {
            Invoke-StaffTestNode $open $button
            Assert-StaffField 'Грейд' 'Контроль 2'
            Measure-StaffKeyboardFocus $Mode 'Основная специализация' 'Грейд' $edit -Reverse
            Invoke-StaffTestNode $close $button
            Get-StaffTestNode $close $button -Gone
        }
    } finally {
        if ($Mode -eq 'viewer') { Use-StaffInputMode 'editor' }
    }
}
