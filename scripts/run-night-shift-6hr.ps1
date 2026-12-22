$ErrorActionPreference = "Continue"
$logFile = "C:\Users\Vedant\mutant-night-shift\runs\night-shift-6hr.log"
$targetRepo = "C:\Users\Vedant\mutant-demo-target"
$endTime = (Get-Date).AddHours(6)
$pass = 1

function Write-ShiftLog($msg) {
  $ts = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  "[$ts] [NIGHT-SHIFT] $msg" | Tee-Object -FilePath $logFile -Append
}

Write-ShiftLog "Starting 6-hour unattended Mutant Night Shift (UTC)"

while ((Get-Date) -lt $endTime) {
  Write-ShiftLog "--- Starting Pass #$pass ---"
  npx tsx workflow\index.ts $targetRepo
  Write-ShiftLog "--- Completed Pass #$pass ---"
  $pass++
  if ((Get-Date) -lt $endTime) {
    Write-ShiftLog "Cooling down 30s before next pass..."
    Start-Sleep -Seconds 30
  }
}

Write-ShiftLog "6-hour unattended shift finished. Generating Morning Report..."
npx tsx .\scripts\generate-6hr-report.ts
Write-ShiftLog "Morning Report generated."
