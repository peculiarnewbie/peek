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
Assert-Order @('Protect $program', 'Protect $machine', 'FreshCopy $p.source $new',
    'Disable-ScheduledTask', 'Stop-ScheduledTask', 'WaitForExit(10000)',
    'Identity $profileDir $machine', 'Unregister-ScheduledTask', 'New-Service',
    'failure $name', 'Start-Service $name')
Assert-Order @('Stop-Service -Name $name', 'WaitForStatus', 'Identity $machine $profileDir',
    '-MethodName Delete', 'Register-ScheduledTask', 'Start-ScheduledTask')
Assert-Order @('Cannot verify service flags', 'Cannot verify saved flags', 'Stop-Service -Name $name')
Assert-Order @('CreateDirectory($path,$acl)', 'Plain $path', 'AreAccessRulesProtected', 'Unsafe permissions')
Assert-Order @('"{0}" --service --log "{1}\peek-blood.log"', 'PathName=$bin', '-BinaryPathName $bin')
if ($ast.Find({ param($node) $node -is [Management.Automation.Language.CommandAst] -and
    $node.GetCommandName() -in 'Invoke-Expression','cmd','cmd.exe' }, $true)) { throw 'Unsafe evaluation' }
'ok: parsed installer and verified ordering without invoking it'
