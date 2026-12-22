$DurationHours = 6
$IntervalMinutes = 15
$StartTime = Get-Date
$EndTime = $StartTime.AddHours($DurationHours)
$LogFile = "runs\night-shift-6hr.log"

if (-not (Test-Path "runs")) { New-Item -ItemType Directory -Path "runs" | Out-Null }

if (-not $env:SONARQUBE_TOKEN -and $env:SONAR_TOKEN) {
  $env:SONARQUBE_TOKEN = $env:SONAR_TOKEN
}

function Write-ShiftLog($msg) {
  $line = "[$(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssZ')] [NIGHT-SHIFT] $msg"
  Write-Host $line
  Add-Content -Path $LogFile -Value $line
}

Write-ShiftLog "=== STARTING 6-HOUR UNATTENDED RUN (End time: $($EndTime.ToString('HH:mm:ss'))) ==="

$pass = 1
while ((Get-Date) -lt $EndTime) {
  Write-ShiftLog "--- Starting Pass #$pass ---"
  try {
    npx tsx workflow/index.ts 2>&1 | Tee-Object -FilePath $LogFile -Append
    Write-ShiftLog "--- Completed Pass #$pass ---"
  } catch {
    Write-ShiftLog "ERROR in Pass #$pass : $_"
  }

  $remaining = ($EndTime - (Get-Date)).TotalMinutes
  if ($remaining -le 0) { break }

  $sleepMins = [Math]::Min($IntervalMinutes, [Math]::Ceiling($remaining))
  Write-ShiftLog "Sleeping $sleepMins minute(s) before next pass... ($([Math]::Round($remaining, 1)) min left in shift)"
  Start-Sleep -Seconds ($sleepMins * 60)
  $pass++
}

Write-ShiftLog "=== 6-HOUR UNATTENDED RUN COMPLETE ==="
