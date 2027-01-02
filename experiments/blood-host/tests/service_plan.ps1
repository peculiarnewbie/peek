# Parser-only checks. Never evaluate the generated installer on a test machine.
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\install.blood'))
$scriptText = [regex]::Match($source, '(?s)const SCRIPT: str = r#"(.*?)"#').Groups[1].Value
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($scriptText, [ref]$tokens, [ref]$errors)
if ($errors.Count -or !$scriptText) { throw "Cannot parse installer $errors" }

function Assert-Order([string[]]$steps) {
    $offset = 0
    foreach ($step in $steps) {
        $index = $scriptText.IndexOf($step, $offset, [StringComparison]::Ordinal)
        if ($index -lt 0) { throw "Missing or out of order $step" }
        $offset = $index + $step.Length
    }
}
# What is sent has no indents or comments. It must still parse.
$sent = (($scriptText -split "`n").Trim() | Where-Object { $_ -and !$_.StartsWith('#') }) -join "`n"
$null = [Management.Automation.Language.Parser]::ParseInput($sent, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "Cannot parse the sent installer $errors" }
Assert-Order @('Protect $program', 'Protect $machine', 'FreshCopy $p.source $new',
    'Disable-ScheduledTask', 'Stop-ScheduledTask', 'WaitForExit(10000)',
    'Identity $profileDir $machine', 'New-Service -Name', '$newSvc = $true',
    'failure $name', 'Start-Service $name', '$done = $true', 'Unregister-ScheduledTask', 'DropIdentity $profileDir $machine')
Assert-Order @('Stop-Service -Name $name', 'WaitForStatus', 'Identity $machine $profileDir',
    'Register-ScheduledTask -TaskName', 'RemoveService', 'Start-ScheduledTask')
# A lookup that finds nothing must not turn a finished uninstall into a failure.
Assert-Order @('New-ScheduledTaskAction', 'exit 0', '$why = $_.Exception.Message')
Assert-Order @('$svc.PathName -cne $p.live', 'Cannot verify service flags', 'Arguments -cne $p.live', 'Cannot verify saved flags')
Assert-Order @('Cannot verify service flags', 'Cannot verify saved flags', 'Stop-Service -Name $name')
# Unnamed sections would include the audit rules, which need a privilege more.
Assert-Order @("'Access,Owner')", 'CreateDirectory($path,$acl)', 'Plain $path', 'AdminOnly', 'SetAccessControl($path,$acl)', 'AreAccessRulesProtected', 'Unsafe permissions')
Assert-Order @('"{0}" --service --log "{1}\peek.log"', 'PathName=$bin', '-BinaryPathName $bin')
if ($ast.Find({ param($node) $node -is [Management.Automation.Language.CommandAst] -and
    $node.GetCommandName() -in 'Invoke-Expression','cmd','cmd.exe' }, $true)) { throw 'Unsafe evaluation' }

# Run single functions of it: the identity ones on a temporary folder, and
# Restore with every command it uses replaced.
function Get-Part($name) {
    $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
}
foreach ($part in 'Plain','AdminOnly','FreshCopy','Identity','DropIdentity') { . ([scriptblock]::Create((Get-Part $part).Extent.Text)) }
# Folders an earlier host left are taken over only if none but administrators
# could have put anything in them.
$trusted = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
foreach ($case in @(
    @($true, 'O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'),
    # As Rust leaves %ProgramData%\peek, readable by who installed it.
    @($true, 'O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;S-1-5-21-1-2-3-1001)'),
    # As a folder under Program Files inherits it.
    @($true, "O:BAD:AI(A;ID;FA;;;$trusted)(A;CIIOID;GA;;;$trusted)(A;ID;FA;;;SY)(A;OICIIOID;GA;;;SY)(A;ID;FA;;;BA)(A;OICIIOID;GA;;;BA)(A;ID;0x1200a9;;;BU)(A;OICIIOID;GXGR;;;BU)(A;OICIIOID;GA;;;CO)(A;ID;0x1200a9;;;AC)(A;OICIIOID;GXGR;;;AC)"),
    # Made by a user, who may always change its rights.
    @($false, 'O:S-1-5-21-1-2-3-1001D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'),
    # As a new folder under ProgramData inherits it: users may add files.
    @($false, 'O:BAD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIIOID;GA;;;CO)(A;OICIID;0x1200a9;;;BU)(A;CIID;DCLCRPCR;;;BU)'),
    @($false, 'O:BAD:P(A;OICI;FA;;;SY)(A;OICI;GW;;;BU)'),
    @($false, 'O:BAD:P(A;OICI;FA;;;SY)(A;OICI;0x1301bf;;;AU)')
)) {
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetSecurityDescriptorSddlForm($case[1])
    if ((AdminOnly $acl) -ne $case[0]) { throw "AdminOnly is not $($case[0]) for $($case[1])" }
}
$root = Join-Path ([IO.Path]::GetTempPath()) "peek-plan-$PID"
$a = "$root\profile"
$b = "$root\machine"
[void][IO.Directory]::CreateDirectory($a)
[void][IO.Directory]::CreateDirectory($b)
try {
    function Put($dir,$who) { foreach ($item in 'token','host-id','clients.json') { [IO.File]::WriteAllText("$dir\$item", $who) } }
    function Is($dir,$who) {
        foreach ($item in 'token','host-id','clients.json') {
            $has = if ([IO.File]::Exists("$dir\$item")) { [IO.File]::ReadAllText("$dir\$item") } else { '' }
            if ($has -ne $who) { throw "$dir\$item is '$has', not '$who'" }
        }
    }
    # An old machine copy never outlives the profile's.
    Put $b 'stale'; Put $a 'live'
    Identity $a $b; Is $b 'live'
    DropIdentity $a $b; Is $a ''; Is $b 'live'
    Identity $b $a; DropIdentity $b $a; Is $a 'live'; Is $b ''
    # Nothing is dropped unless the other copy is there.
    DropIdentity $a $b; Is $a 'live'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }

$restore = Get-Part 'Restore'
$fakes = 'Stop-Service','Get-CimInstance','Invoke-CimMethod','Get-Service','Unregister-ScheduledTask','Start-Service',
    'Enable-ScheduledTask','Start-ScheduledTask','Remove-NetFirewallRule','New-NetFirewallRule'
$used = $restore.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true) |
    ForEach-Object { $_.GetCommandName() } | Where-Object { $_ -ne 'Out-Null' }
if ($used | Where-Object { $_ -notin $fakes }) { throw "Restore runs a command with no fake: $used" }
foreach ($fake in $fakes) {
    $gives = if ($fake -eq 'Get-Service') { '$script:there' } elseif ($fake -eq 'Get-CimInstance') { '$true' } else { '' }
    . ([scriptblock]::Create("function $fake { `$script:ran += '$fake'; $gives }"))
}
. ([scriptblock]::Create($restore.Extent.Text))
function Case($svcWas,$taskWas,$newSvc,$newTask,$wall,$there,$expected) {
    $name = 'not-a-service'
    $script:there = $there
    $script:ran = @()
    Restore
    if (($script:ran -join ' ') -ne $expected) { throw "Restore ran '$($script:ran -join ' ')', not '$expected'" }
}
Case $true $false $false $false $null $true 'Get-Service Start-Service'
Case $true $false $false $true $null $true 'Get-Service Unregister-ScheduledTask Start-Service'
Case $true $false $false $true $null $null 'Get-Service Enable-ScheduledTask Start-ScheduledTask'
Case $false $true $true $false @{LocalPort=1} $null 'Stop-Service Get-CimInstance Invoke-CimMethod Enable-ScheduledTask Start-ScheduledTask Remove-NetFirewallRule New-NetFirewallRule'
Case $false $false $true $false $null $null 'Stop-Service Get-CimInstance Invoke-CimMethod'
'ok: parsed installer, checked its order, folder takeover, identity moves and recovery without installing'
