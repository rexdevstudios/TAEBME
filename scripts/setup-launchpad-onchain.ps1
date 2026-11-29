<#
.SYNOPSIS
  POOLNET Interactive On-Chain Launchpad & Safe 2-of-3 Operator Wizard (Phase GH).
  100% Non-Custodial · Local Encrypted Foundry Keystores Only · Zero Private Keys in Git/Vercel.

.DESCRIPTION
  Guides the operator through:
   Stage 1: Select Base Sepolia (Testnet, Free) or Base Mainnet (Production, Safe 2-of-3) + Keystore & ETH balance check.
   Stage 2: (Mainnet) Create Gnosis Safe 2-of-3 on-chain directly via SafeProxyFactory (no app.safe.global browser needed).
   Stage 3: Atomic Foundry deploy (DeployBaseSepolia.s.sol or DeployBaseMainnet.s.sol).
   Stage 4: Auto-wire Vercel & Cloudflare env vars (`bun run wire:launchpad --apply`) + save public record to `scratch/`.

.EXAMPLE
  bun run ops:deploy:launchpad
#>

$ErrorActionPreference = 'Stop'

$SAFE_PROXY_FACTORY   = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67'
$SAFE_L2_SINGLETON    = '0x41675C099F32341bf84BFc5382aF534df5C7461a'
$SAFE_FALLBACK_HANDLER = '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99'
$ZERO_ADDR            = '0x0000000000000000000000000000000000000000'
$KEYSTORE_DIR         = Join-Path $env:USERPROFILE '.foundry\keystores'

Write-Host ""
Write-Host "========================================================================" -ForegroundColor Cyan
Write-Host "  POOLNET ON-CHAIN LAUNCHPAD & SAFE 2-OF-3 OPERATOR WIZARD (PHASE GH)" -ForegroundColor Cyan
Write-Host "  100% Non-Custodial · Encrypted Local Keystore · Zero Browser Required" -ForegroundColor Cyan
Write-Host "========================================================================" -ForegroundColor Cyan

if (-not (Get-Command forge -ErrorAction SilentlyContinue) -or -not (Get-Command cast -ErrorAction SilentlyContinue)) {
  throw "Foundry (forge / cast) tidak ditemukan di PATH. Pastikan Foundry sudah terpasang."
}

# ------------------------------------------------------------------------------
# STAGE 1: Network Selection, Local Encrypted Keystore & Live ETH Balance Check
# ------------------------------------------------------------------------------
Write-Host "`n[STAGE 1/4] Pilih Jaringan Target:" -ForegroundColor Yellow
Write-Host "  1. Base Sepolia (Testnet · Chain 84532 · GRATIS, tidak perlu Safe)"
Write-Host "  2. Base Mainnet (Production · Chain 8453 · Cetak Safe 2-of-3 otomatis)"
$choice = Read-Host "Pilih (1 atau 2) [default: 1]"
$isMainnet = ($choice -eq '2')
$network = if ($isMainnet) { 'base-mainnet' } else { 'base-sepolia' }
$rpcUrl  = if ($isMainnet) { 'https://mainnet.base.org' } else { 'https://sepolia.base.org' }

if (-not (Test-Path $KEYSTORE_DIR)) {
  New-Item -ItemType Directory -Path $KEYSTORE_DIR -Force | Out-Null
}

$deployerKeystore = Join-Path $KEYSTORE_DIR 'deployer'
if (-not (Test-Path $deployerKeystore)) {
  Write-Host "`n-> Keystore terenkripsi 'deployer' belum ada." -ForegroundColor Yellow
  Write-Host "   Pilih: [1] Import private key dompet Anda (input tersembunyi)  [2] Generate keystore baru"
  $ksChoice = Read-Host "Pilih (1 atau 2) [default: 1]"
  if ($ksChoice -eq '2') {
    cast wallet new $KEYSTORE_DIR --unsafe-password "" | Out-Null
    Write-Host "   Gunakan: cast wallet import deployer --interactive untuk memberi nama 'deployer' dengan password Anda." -ForegroundColor Cyan
    cast wallet import deployer --interactive
  } else {
    cast wallet import deployer --interactive
  }
}

Write-Host "`n-> Membaca alamat publik keystore 'deployer'..." -ForegroundColor Cyan
$deployerAddr = (cast wallet address --account deployer).Trim()
if ($deployerAddr -notmatch '^0x[a-fA-F0-9]{40}$') {
  throw "Gagal membaca alamat publik dari keystore 'deployer'."
}
Write-Host "   Deployer Public Address : $deployerAddr" -ForegroundColor Green

while ($true) {
  $balEth = (cast balance $deployerAddr --ether --rpc-url $rpcUrl).Trim()
  Write-Host "   Saldo ETH ($network)    : $balEth ETH" -ForegroundColor Cyan
  $balNum = [double]::Parse($balEth, [System.Globalization.CultureInfo]::InvariantCulture)
  $minEth = if ($isMainnet) { 0.005 } else { 0.001 }
  if ($balNum -ge $minEth) {
    break
  }
  Write-Host "`n[!] Saldo ETH belum cukup (minimal $minEth ETH untuk gas deploy)." -ForegroundColor Red
  if ($isMainnet) {
    Write-Host "    Kirim ~0.015 ETH (jaringan Base Mainnet) ke: $deployerAddr" -ForegroundColor Yellow
  } else {
    Write-Host "    Klaim Sepolia ETH GRATIS ke: $deployerAddr" -ForegroundColor Yellow
    Write-Host "    Faucet: https://www.alchemy.com/faucets/base-sepolia" -ForegroundColor Yellow
  }
  $retry = Read-Host "Tekan ENTER setelah ETH masuk untuk cek ulang saldo (atau ketik 'q' untuk keluar)"
  if ($retry -eq 'q') { exit 0 }
}

# ------------------------------------------------------------------------------
# STAGE 2: (Mainnet Only) Create or Verify Gnosis Safe 2-of-3 On-Chain
# ------------------------------------------------------------------------------
$safeTreasury = ''
if ($isMainnet) {
  Write-Host "`n[STAGE 2/4] Gnosis Safe 2-of-3 Treasury (Base Mainnet)" -ForegroundColor Yellow
  $existingSafe = Read-Host "Sudah punya alamat Safe 2-of-3 di Base Mainnet? (tempel 0x... atau tekan ENTER untuk cetak baru via terminal)"
  if ($existingSafe -match '^0x[a-fA-F0-9]{40}$') {
    $safeTreasury = $existingSafe.Trim()
  } else {
    $owner1 = $deployerAddr
    Write-Host "   Owner 1 (otomatis): $owner1" -ForegroundColor Green

    $owner2 = Read-Host "Masukkan alamat publik Owner 2 (atau tekan ENTER untuk generate keystore lokal baru)"
    if ($owner2 -notmatch '^0x[a-fA-F0-9]{40}$') {
      Write-Host "-> Membuat keystore terenkripsi lokal Owner 2 (masukkan password)..." -ForegroundColor Cyan
      $out2 = cast wallet new $KEYSTORE_DIR --password | Out-String
      if ($out2 -match 'Address:\s*(0x[a-fA-F0-9]{40})') { $owner2 = $Matches[1] }
      else { throw "Gagal membaca alamat Owner 2 dari output cast wallet new." }
      Write-Host "   Owner 2 Public Address: $owner2" -ForegroundColor Green
    }

    $owner3 = Read-Host "Masukkan alamat publik Owner 3 (atau tekan ENTER untuk generate keystore lokal baru)"
    if ($owner3 -notmatch '^0x[a-fA-F0-9]{40}$') {
      Write-Host "-> Membuat keystore terenkripsi lokal Owner 3 (masukkan password)..." -ForegroundColor Cyan
      $out3 = cast wallet new $KEYSTORE_DIR --password | Out-String
      if ($out3 -match 'Address:\s*(0x[a-fA-F0-9]{40})') { $owner3 = $Matches[1] }
      else { throw "Gagal membaca alamat Owner 3 dari output cast wallet new." }
      Write-Host "   Owner 3 Public Address: $owner3" -ForegroundColor Green
    }

    $saltNonce = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds().ToString()
    Write-Host "`n-> Membangun calldata Safe v1.4.1 setup([Owner1,Owner2,Owner3], threshold=2)..." -ForegroundColor Cyan
    $initializer = (cast calldata "setup(address[],uint256,address,bytes,address,address,uint256,address)" "[$owner1,$owner2,$owner3]" 2 $ZERO_ADDR 0x $SAFE_FALLBACK_HANDLER $ZERO_ADDR 0 $ZERO_ADDR).Trim()

    Write-Host "-> Mengirim transaksi createProxyWithNonce ke SafeProxyFactory ($SAFE_PROXY_FACTORY)..." -ForegroundColor Yellow
    $txOut = cast send $SAFE_PROXY_FACTORY "createProxyWithNonce(address,bytes,uint256)" $SAFE_L2_SINGLETON $initializer $saltNonce --rpc-url $rpcUrl --account deployer --json | ConvertFrom-Json
    $proxyTopic = '0x4f51faf6c4561ff95f067657e43439f0f856d97c04d9ec9070a6199ad418e235'
    $proxyLog = $txOut.logs | Where-Object { $_.topics[0] -eq $proxyTopic } | Select-Object -First 1
    if ($proxyLog -and $proxyLog.topics.Count -ge 2) {
      $safeTreasury = '0x' + $proxyLog.topics[1].Substring($proxyLog.topics[1].Length - 40)
    } else {
      $safeTreasury = Read-Host "Transaksi Safe sukses (tx: $($txOut.transactionHash)). Tempel alamat Proxy Safe baru dari BaseScan (0x...)"
    }
    Write-Host "   [OK] Gnosis Safe 2-of-3 Base Mainnet tercipta: $safeTreasury" -ForegroundColor Green
  }

  $env:MAINNET_SAFE_TREASURY_ADDRESS = $safeTreasury
  $env:ADMIN_WALLET_PUBLIC_ADDRESS   = $deployerAddr
  Write-Host "`n-> Menjalankan verifikasi on-chain Safe 2-of-3 (bun run preflight:mainnet)..." -ForegroundColor Cyan
  bun run preflight:mainnet
  if ($LASTEXITCODE -ne 0) { throw "Preflight Mainnet Safe gagal. Periksa alamat Safe Anda." }
} else {
  Write-Host "`n[STAGE 2/4] Testnet Base Sepolia — Safe Multisig dilewati (menggunakan EOA $deployerAddr)." -ForegroundColor Green
  $env:TESTNET_TREASURY_ADDRESS    = $deployerAddr
  $env:ADMIN_WALLET_PUBLIC_ADDRESS = $deployerAddr
}

# ------------------------------------------------------------------------------
# STAGE 3: Atomic Foundry Deployment
# ------------------------------------------------------------------------------
Write-Host "`n[STAGE 3/4] Menjalankan Atomic Foundry Deploy ke $network..." -ForegroundColor Yellow
if ($isMainnet) {
  forge script contracts/script/DeployBaseMainnet.s.sol:DeployBaseMainnet --rpc-url $rpcUrl --broadcast --account deployer
} else {
  forge script contracts/script/DeployBaseSepolia.s.sol:DeployBaseSepolia --rpc-url $rpcUrl --broadcast --account deployer
}
if ($LASTEXITCODE -ne 0) { throw "Foundry deploy gagal pada $network." }

# ------------------------------------------------------------------------------
# STAGE 4: Auto-Wire Vercel & Cloudflare + Save Public Deployment Record
# ------------------------------------------------------------------------------
Write-Host "`n[STAGE 4/4] Memasang otomatis env Vercel + Cloudflare Worker..." -ForegroundColor Yellow
$scratchDir = Join-Path $PSScriptRoot '..\scratch'
if (-not (Test-Path $scratchDir)) { New-Item -ItemType Directory -Path $scratchDir -Force | Out-Null }
$recordFile = Join-Path $scratchDir "deployment-record-$network.txt"

bun run wire:launchpad --network=$network --apply | Tee-Object -FilePath $recordFile
if ($LASTEXITCODE -ne 0) { throw "Auto-wire Vercel/Cloudflare gagal." }

Write-Host "`n[DONE] Seluruh hasil matang tersimpan di: $recordFile" -ForegroundColor Green
Write-Host "       (Hanya berisi alamat kontrak publik & deployBlock — 0 private key)." -ForegroundColor Cyan
