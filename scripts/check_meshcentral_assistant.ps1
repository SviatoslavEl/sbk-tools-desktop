param([Parameter(Mandatory)][string]$Root)

$ErrorActionPreference = 'Stop'
$file = Join-Path $Root 'MeshCentral Assistant\MeshCentralAssistant.exe'
python (Join-Path $PSScriptRoot 'stage_meshcentral_assistant.py') --root $Root --verify
if ($LASTEXITCODE -ne 0) { throw 'MeshCentral Assistant files do not match the pinned distribution' }

# Let Windows validate the trust chain and timestamp on the untouched binary.
# Reject a catalog-only signature even when the file is known to this machine.
$signature = Get-AuthenticodeSignature -LiteralPath $file -ErrorAction Stop
if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
    $null -eq $signature.SignerCertificate -or $null -eq $signature.TimeStamperCertificate) {
    throw "MeshCentral Assistant requires a trusted timestamped Authenticode signature (status: $($signature.Status))"
}
$publisher = $signature.SignerCertificate.GetNameInfo(
    [System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
if ($publisher -cne 'Open Source Developer, Ylian Saint-Hilaire') {
    throw "Unexpected MeshCentral Assistant publisher: $publisher"
}
Write-Host "Verified MeshCentral Assistant, publisher $publisher, trusted Authenticode signature and timestamp"
