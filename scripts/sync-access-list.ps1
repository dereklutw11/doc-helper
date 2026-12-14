<#
.SYNOPSIS
  將本機 allowed-emails.txt 同步至 Cloudflare Zero Trust Reusable Access Policy。
.DESCRIPTION
  讀取專案根目錄的 .env（不進版控）與 allowed-emails.txt（不進版控），
  將所有有效 Email 批次更新至指定的 Cloudflare Access Policy。
#>

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $root '.env'
$listPath = Join-Path $root 'allowed-emails.txt'

if (-not (Test-Path $envPath)) {
  Write-Error "找不到 .env 檔案！請先複製 .env.example 為 .env 並填入 CLOUDFLARE_API_TOKEN。"
}
if (-not (Test-Path $listPath)) {
  Write-Error "找不到 allowed-emails.txt 檔案！"
}

# 載入 .env
$config = @{}
Get-Content $envPath -Encoding UTF8 | ForEach-Object {
  $line = $_.Trim()
  if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
    $parts = $line.Split('=', 2)
    $config[$parts[0].Trim()] = $parts[1].Trim().Trim('"').Trim("'")
  }
}

$accountId = $config['CLOUDFLARE_ACCOUNT_ID']
$apiToken = $config['CLOUDFLARE_API_TOKEN']
$policyId = $config['CLOUDFLARE_ACCESS_POLICY_ID']
$policyName = if ($config['CLOUDFLARE_ACCESS_POLICY_NAME']) { $config['CLOUDFLARE_ACCESS_POLICY_NAME'] } else { '公文小老師允許名單' }

if (-not $accountId -or -not $apiToken -or -not $policyId -or $apiToken -like 'YOUR_*') {
  Write-Error "請先於 .env 填入有效的 CLOUDFLARE_ACCOUNT_ID、CLOUDFLARE_API_TOKEN 與 CLOUDFLARE_ACCESS_POLICY_ID。"
}

# 解析 allowed-emails.txt（支援每行一個或逗號分隔，自動去重與小寫化）
$emails = New-Object System.Collections.Generic.HashSet[string]
Get-Content $listPath -Encoding UTF8 | ForEach-Object {
  $line = $_.Trim()
  if ($line -and -not $line.StartsWith('#')) {
    $line -split '[,;；\s]+' | ForEach-Object {
      $em = $_.Trim().ToLowerInvariant()
      if ($em -match '^[^@\s]+@[^@\s]+\.[^@\s]+$') {
        [void]$emails.Add($em)
      }
    }
  }
}

if ($emails.Count -eq 0) {
  Write-Error "allowed-emails.txt 內沒有任何合法 Email，已中止同步以防清空名單。"
}

$includeRules = @()
foreach ($em in ($emails | Sort-Object)) {
  $includeRules += @{ email = @{ email = $em } }
}

$payload = @{
  name     = $policyName
  decision = 'allow'
  include  = $includeRules
} | ConvertTo-Json -Depth 6

$headers = @{
  'Authorization' = "Bearer $apiToken"
  'Content-Type'  = 'application/json'
}

# 自動依名稱查詢正確的 Reusable Policy ID，避免手動 ID 誤差
$listUri = "https://api.cloudflare.com/client/v4/accounts/$accountId/access/policies"
$listRes = Invoke-RestMethod -Uri $listUri -Method Get -Headers $headers
$matched = $listRes.result | Where-Object { $_.name -eq $policyName } | Select-Object -First 1
if ($matched) {
  $policyId = $matched.id
}

$uri = "https://api.cloudflare.com/client/v4/accounts/$accountId/access/policies/$policyId"

Write-Output "正在同步 $($emails.Count) 筆 Email 至 Cloudflare Access Policy ($policyName / $policyId)..."
$response = Invoke-RestMethod -Uri $uri -Method Put -Headers $headers -Body ([System.Text.Encoding]::UTF8.GetBytes($payload))

if ($response.success) {
  Write-Output "✅ 同步成功！目前已允許 $($emails.Count) 位使用者存取。"
} else {
  Write-Error "同步失敗：$($response | ConvertTo-Json -Depth 5)"
}
