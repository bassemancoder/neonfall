#requires -Version 7.0
[CmdletBinding()]
param(
    [switch]$Reset,
    [ValidatePattern('^$|^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$')]
    [string]$TemporaryRoleAssignmentId = ''
)

$script:ResetRepositoryRoot = Split-Path -Parent $PSScriptRoot
# Read from infra/deploy.json and the private infra/deploy.local.json when the reset runs; see Set-ResetTarget.
$script:ResetTarget = $null
$script:ResetShardHostPattern = $null
$script:ResetBoards = @(
  'architect:coopStandard', 'architect:coopWide', 'architect:powers', 'architect:solo', 'architect:teamWar', 'architect:versus', 'architect:war',
  'blitz:coopStandard', 'blitz:coopWide', 'blitz:powers', 'blitz:solo', 'blitz:versus', 'blitz:war',
  'cosmic:coopStandard', 'cosmic:coopWide', 'cosmic:powers', 'cosmic:solo', 'cosmic:teamWar', 'cosmic:versus', 'cosmic:war',
  'marathon:coopStandard', 'marathon:coopWide', 'marathon:powers', 'marathon:solo', 'marathon:teamWar', 'marathon:versus', 'marathon:war',
  'sprint:coopStandard', 'sprint:coopWide', 'sprint:powers', 'sprint:solo', 'sprint:versus', 'sprint:war',
  'ultra:coopStandard', 'ultra:coopWide', 'ultra:powers', 'ultra:solo', 'ultra:versus', 'ultra:war'
)
$script:ResetContributorRole = '00000000-0000-0000-0000-000000000002'
# Shards run as Azure Container Apps; their running status and template come from this ARM API version.
$script:ResetContainerAppsApi = '2025-07-01'
$script:ResetCosmosProgram = @'
import { CosmosClient } from '@azure/cosmos';
import { AzureCliCredential } from '@azure/identity';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const operation = process.argv[2] ?? 'preview';
const context = JSON.parse(process.argv[3]);
const boards = Object.freeze([...context.boards]);
const boardCapacity = 200;
const target = Object.freeze(context.target);
const report = { operation, deleted: 0, alreadyAbsent: 0 };
class ResetError extends Error {}
function requireCondition(condition, message) {
  if (!condition) throw new ResetError(message);
}
const sameCounts = (first, second) => JSON.stringify(Object.entries(first).sort()) === JSON.stringify(Object.entries(second).sort());
const options = () => ({ abortSignal: AbortSignal.timeout(20000) });
const client = new CosmosClient({
  endpoint: target.endpoint,
  aadCredentials: new AzureCliCredential(),
  connectionPolicy: { requestTimeout: 15000, retryOptions: { maxRetryAttemptCount: 0 } },
});
const container = client.database(target.database).container(target.container);

async function countBoards() {
  const { resource } = await container.read(options());
  requireCondition(resource?.id === target.container, 'Container mismatch');
  requireCondition(JSON.stringify(resource.partitionKey?.paths) === '["/leaderboardId"]', 'Partition key mismatch');
  const { resources: existing } = await container.items.query('SELECT DISTINCT VALUE c.leaderboardId FROM c', options()).fetchAll();
  requireCondition(existing.length <= 64 && existing.every(board => typeof board === 'string'), 'Unexpected partition inventory');
  const counts = {};
  for (const board of [...new Set([...boards, ...existing])].sort()) {
    const { resources } = await container.items.query({
      query: 'SELECT VALUE COUNT(1) FROM c WHERE c.leaderboardId = @board',
      parameters: [{ name: '@board', value: board }],
    }, { ...options(), partitionKey: board }).fetchAll();
    requireCondition(resources.length === 1 && Number.isSafeInteger(resources[0]) && resources[0] >= 0, 'Invalid aggregate count');
    counts[board] = resources[0];
  }
  const { resources: total } = await container.items.query('SELECT VALUE COUNT(1) FROM c', options()).fetchAll();
  requireCondition(total[0] === Object.values(counts).reduce((sum, count) => sum + count, 0), 'Counts changed during preview; run again');
  return counts;
}

function validateBackup(backup) {
  requireCondition(backup?.version === 1, 'Backup version mismatch');
  requireCondition(JSON.stringify(backup.target) === JSON.stringify(target), 'Backup target mismatch');
  requireCondition(JSON.stringify(backup.boards) === JSON.stringify(boards), 'Backup board selection mismatch');
  requireCondition(Number.isFinite(Date.parse(backup.capturedAt)), 'Backup capture time missing');
  requireCondition(sameCounts(backup.counts, context.approvedCounts), 'Backup counts mismatch');
  requireCondition(Array.isArray(backup.documents), 'Backup documents missing');
  const counts = Object.fromEntries(boards.map(board => [board, 0]));
  const keys = new Set();
  for (const document of backup.documents) {
    requireCondition(typeof document?.id === 'string' && document.id.length > 0, 'Invalid snapshot ID');
    requireCondition(boards.includes(document.leaderboardId), 'Unapproved snapshot partition');
    requireCondition(typeof document._etag === 'string' && document._etag.length > 0, 'Missing snapshot concurrency token');
    const key = JSON.stringify([document.leaderboardId, document.id]);
    requireCondition(!keys.has(key), 'Duplicate snapshot document');
    keys.add(key);
    counts[document.leaderboardId] += 1;
  }
  requireCondition(boards.every(board => counts[board] === context.approvedCounts[board]), 'Snapshot counts mismatch');
}

try {
  requireCondition(['preview', 'capture', 'delete'].includes(operation), 'Unknown operation');
  let before;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      before = await countBoards();
      break;
    } catch (error) {
      if (operation !== 'preview' || !context.waitForGrant || Number(error.code ?? error.statusCode) !== 403 || attempt === 11) throw error;
      console.error('Waiting for the temporary Cosmos permission to propagate...');
      await delay(10000);
    }
  }
  report.counts = before;
  const selectedTotal = boards.reduce((sum, board) => sum + before[board], 0);
  const maximumRows = boards.length * boardCapacity;
  requireCondition(selectedTotal <= maximumRows, `More than ${maximumRows} selected rows; review this unexpected scope manually`);
  if (operation !== 'preview') {
    const phrase = `RESET SCOREBOARD ${target.subscription} ${target.account}/${target.database}/${target.container} ${boards.join(',')} AND STOP LISTED SHARDS`;
    requireCondition(context.confirmation === phrase && context.quiesced === true, 'Fresh confirmation and stopped writers are required');
    requireCondition(sameCounts(before, context.approvedCounts), 'Counts changed after confirmation; no deletion allowed');
  }
  if (operation === 'capture') {
    const documents = [];
    for (const board of boards) {
      const { resources } = await container.items.query({
        query: 'SELECT TOP @limit * FROM c WHERE c.leaderboardId = @board',
        parameters: [{ name: '@limit', value: before[board] + 1 }, { name: '@board', value: board }],
      }, { ...options(), partitionKey: board, maxItemCount: boardCapacity + 1 }).fetchAll();
      requireCondition(resources.length === before[board], 'Snapshot changed; no deletion allowed');
      documents.push(...resources);
    }
    requireCondition(sameCounts(await countBoards(), before), 'Counts changed during backup; no deletion allowed');
    const backup = { version: 1, target, boards, capturedAt: new Date().toISOString(), counts: before, documents };
    validateBackup(backup);
    await writeFile(context.backupPath, JSON.stringify(backup, null, 2), { flag: 'wx', mode: 0o600, flush: true });
    validateBackup(JSON.parse(await readFile(context.backupPath, 'utf8')));
    report.backedUp = documents.length;
  }
  if (operation === 'delete') {
    const bytes = await readFile(context.backupPath);
    requireCondition(createHash('sha256').update(bytes).digest('hex') === context.backupSha256.toLowerCase(), 'Backup changed after ACL validation');
    const backup = JSON.parse(bytes.toString('utf8'));
    validateBackup(backup);
    report.backedUp = backup.documents.length;
    let failure;
    for (const document of backup.documents) {
      try {
        await container.item(document.id, document.leaderboardId).delete({
          ...options(), accessCondition: { type: 'IfMatch', condition: document._etag },
        });
        report.deleted += 1;
      } catch (error) {
        if (Number(error.code ?? error.statusCode) === 404) report.alreadyAbsent += 1;
        else { failure = error; break; }
      }
    }
    delete report.counts;
    report.remaining = await countBoards();
    const unselected = counts => Object.fromEntries(Object.entries(counts).filter(([board]) => !boards.includes(board)));
    requireCondition(sameCounts(unselected(before), unselected(report.remaining)), 'Unselected partition counts changed');
    if (failure) throw failure;
    requireCondition(boards.every(board => report.remaining[board] === 0), 'Selected rows remain; do not retry without a new confirmation');
    report.verified = true;
  }
} catch (error) {
  const code = String(error.statusCode ?? error.code ?? 'unknown');
  report.error = error instanceof ResetError ? error.message : `Operation failed (status ${/^\d{3}$/.test(code) ? code : 'unreported'}); private details suppressed`;
  process.exitCode = 1;
} finally {
  client.dispose();
  console.log(JSON.stringify(report));
}
'@

function Assert-ResetCondition([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

function Set-ResetTarget {
    $program = 'const { readDeployTarget, requireSiteHost } = await import(process.argv[2]); const target = readDeployTarget(); requireSiteHost(target); console.log(JSON.stringify(target));'
    $loader = ([uri](Join-Path $PSScriptRoot 'deployTarget.mjs')).AbsoluteUri
    $output = $program | & node --input-type=module - $loader
    if ($LASTEXITCODE -ne 0) { throw 'The deployment target could not be read.' }
    $config = ($output -join "`n") | ConvertFrom-Json -AsHashtable
    Assert-ResetCondition ([bool]$config.subscription -and [bool]$config.operatorPrincipal) 'Set "subscription" and "operatorPrincipal" (your Azure AD object ID) in infra/deploy.local.json first.'
    $script:ResetTarget = [ordered]@{
        subscription = $config.subscription
        resourceGroup = $config.resourceGroup
        account = "$($config.name)-db"
        endpoint = "https://$($config.name)-db.documents.azure.com:443/"
        database = 'neonfall'
        container = 'scores'
        principal = $config.operatorPrincipal
    }
    $script:ResetShardHostPattern = '^s[^.]+\.' + [regex]::Escape($config.siteHost) + '$'
}

function Invoke-ResetAzure([string[]]$Arguments) {
    if ($Arguments[0] -notin @('account', 'ad')) {
        $Arguments += @('--subscription', $script:ResetTarget.subscription)
    }
    $output = & az @Arguments --only-show-errors --output json
    if ($LASTEXITCODE -ne 0) { throw "Azure CLI failed: $($Arguments[0..1] -join ' ')" }
    if ($output) { ($output -join "`n") | ConvertFrom-Json -AsHashtable }
}

function Invoke-ResetCosmos([string]$Operation, [hashtable]$Context) {
    $output = $script:ResetCosmosProgram | & node --input-type=module - $Operation ($Context | ConvertTo-Json -Depth 20 -Compress)
    if ($LASTEXITCODE -ne 0) {
        Write-Host ($output -join "`n")
        throw "Cosmos $Operation failed. No automatic data restore or deletion retry will be attempted."
    }
    ($output -join "`n") | ConvertFrom-Json -AsHashtable
}

function Get-ResetIdentity {
    $target = $script:ResetTarget
    $account = Invoke-ResetAzure @('account', 'show', '--query', '{id:id,name:name,user:user.name}')
    Assert-ResetCondition ($account.id -eq $target.subscription) 'The active Azure subscription is not the confirmed Neonfall subscription.'
    $principal = Invoke-ResetAzure @('ad', 'signed-in-user', 'show', '--query', 'id')
    Assert-ResetCondition ($principal -eq $target.principal) 'The signed-in Azure user is not the expected operator.'
    $cosmos = Invoke-ResetAzure @('cosmosdb', 'show', '-g', $target.resourceGroup, '-n', $target.account, '--query', '{id:id,endpoint:documentEndpoint,disableLocalAuth:disableLocalAuth}')
    Assert-ResetCondition ($cosmos.endpoint -eq $target.endpoint -and $cosmos.disableLocalAuth -eq $true) 'The Cosmos target or authentication configuration changed.'
    @{ account = $account; cosmos = $cosmos }
}

function Test-ResetWriterStore([hashtable]$Settings, [string]$Name) {
    $target = $script:ResetTarget
    if (-not $Settings.COSMOS_ENDPOINT) { return $false }
    Assert-ResetCondition ([uri]::IsWellFormedUriString($Settings.COSMOS_ENDPOINT, [UriKind]::Absolute)) "Cannot resolve the store endpoint for $Name."
    if (([uri]$Settings.COSMOS_ENDPOINT).Host -ne ([uri]$target.endpoint).Host) { return $false }
    $database = $Settings.COSMOS_DATABASE ?? 'neonfall'
    $container = $Settings.COSMOS_CONTAINER ?? 'scores'
    return $database -eq $target.database -and $container -eq $target.container
}

function Get-ResetWriterHealth([string]$Name, [string]$State, [string]$HealthUrl) {
    if ($State -ne 'Running') { return $null }
    # A running container app may be scaled to zero; this request wakes it.
    $health = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 60
    Assert-ResetCondition ($health.ok -eq $true -and $null -ne $health.rooms -and $null -ne $health.shard -and $null -ne $health.accepting -and $health.version) "Writer $Name has incomplete health information."
    $health
}

function Get-ResetWriters {
    # Shards run as container apps; App Service apps are still checked so a leftover writer is never missed.
    $apps = @(Invoke-ResetAzure @('webapp', 'list', '--query', '[].{id:id,name:name,resourceGroup:resourceGroup,state:state,defaultHostName:defaultHostName,hostNames:hostNames}'))
    foreach ($app in $apps) {
        $slots = @(Invoke-ResetAzure @('webapp', 'deployment', 'slot', 'list', '-g', $app.resourceGroup, '-n', $app.name, '--query', '[].{id:id,name:name,state:state,defaultHostName:defaultHostName,hostNames:hostNames}'))
        foreach ($candidate in @($app) + $slots) {
            $arguments = @('webapp', 'config', 'appsettings', 'list', '-g', $app.resourceGroup, '-n', $app.name, '--query', "[?name=='COSMOS_ENDPOINT' || name=='COSMOS_DATABASE' || name=='COSMOS_CONTAINER'].{name:name,value:value}")
            if ($candidate.id -ne $app.id) { $arguments += @('--slot', ($candidate.name -split '/')[-1]) }
            $settings = @{}
            foreach ($setting in @(Invoke-ResetAzure $arguments)) { $settings[$setting.name] = $setting.value }
            if (-not (Test-ResetWriterStore $settings $candidate.name)) { continue }
            Assert-ResetCondition ($candidate.state -in @('Running', 'Stopped')) "Writer $($candidate.name) is in an unsafe transitional state."
            $hostName = @($candidate.hostNames | Where-Object { $_ -match $script:ResetShardHostPattern } | Select-Object -First 1)
            if ($hostName.Count -eq 0) { $hostName = @($candidate.defaultHostName) }
            $healthUrl = "https://$($hostName[0])/health"
            $health = Get-ResetWriterHealth $candidate.name $candidate.state $healthUrl
            [ordered]@{ id = $candidate.id; name = $candidate.name; kind = 'webapp'; state = $candidate.state; healthUrl = $healthUrl; health = $health }
        }
    }
    foreach ($id in @(Invoke-ResetAzure @('resource', 'list', '--resource-type', 'Microsoft.App/containerApps', '--query', '[].id'))) {
        $app = Invoke-ResetAzure @('resource', 'show', '--ids', $id, '--api-version', $script:ResetContainerAppsApi)
        $settings = @{}
        foreach ($container in @($app.properties.template.containers)) {
            foreach ($variable in @($container.env)) {
                if ($variable.name -in @('COSMOS_ENDPOINT', 'COSMOS_DATABASE', 'COSMOS_CONTAINER')) { $settings[$variable.name] = $variable.value }
            }
        }
        if (-not (Test-ResetWriterStore $settings $app.name)) { continue }
        $state = $app.properties.runningStatus
        Assert-ResetCondition ($state -in @('Running', 'Stopped')) "Writer $($app.name) is in an unsafe transitional state."
        $hostName = @($app.properties.configuration.ingress.customDomains | ForEach-Object { $_.name } | Where-Object { $_ -match $script:ResetShardHostPattern } | Select-Object -First 1)
        if ($hostName.Count -eq 0) { $hostName = @($app.properties.configuration.ingress.fqdn) }
        $healthUrl = "https://$($hostName[0])/health"
        $health = Get-ResetWriterHealth $app.name $state $healthUrl
        [ordered]@{ id = $app.id; name = $app.name; kind = 'containerapp'; state = $state; healthUrl = $healthUrl; health = $health }
    }
}

function Get-ResetWriterState($Writer) {
    if ($Writer.kind -eq 'containerapp') {
        return Invoke-ResetAzure @('resource', 'show', '--ids', $Writer.id, '--api-version', $script:ResetContainerAppsApi, '--query', 'properties.runningStatus')
    }
    Invoke-ResetAzure @('webapp', 'show', '--ids', $Writer.id, '--query', 'state')
}

function Set-ResetWriterRunning($Writer, [bool]$Running) {
    $action = if ($Running) { 'start' } else { 'stop' }
    $desired = if ($Running) { 'Running' } else { 'Stopped' }
    if ($Writer.kind -eq 'containerapp') {
        [void](Invoke-ResetAzure @('resource', 'invoke-action', '--action', $action, '--ids', $Writer.id, '--api-version', $script:ResetContainerAppsApi))
    } else {
        [void](Invoke-ResetAzure @('webapp', $action, '--ids', $Writer.id))
    }
    for ($attempt = 0; $attempt -lt 24 -and (Get-ResetWriterState $Writer) -ne $desired; $attempt++) { Start-Sleep -Seconds 5 }
}

  function Assert-ResetWritersQuiesced($Writers) {
    $current = @(Get-ResetWriters | Sort-Object { $_.id })
    $expectedIds = @($Writers | ForEach-Object { $_.id })
    $currentIds = @($current | ForEach-Object { $_.id })
    Assert-ResetCondition (($expectedIds | ConvertTo-Json -Compress) -ceq ($currentIds | ConvertTo-Json -Compress)) 'The writer inventory changed; no deletion allowed.'
    Assert-ResetCondition (@($current | Where-Object { $_.state -ne 'Stopped' }).Count -eq 0) 'A writer is no longer stopped; no deletion allowed.'
  }

function Get-ResetGrant([string]$AssignmentId) {
    $target = $script:ResetTarget
    Invoke-ResetAzure @('cosmosdb', 'sql', 'role', 'assignment', 'list', '-g', $target.resourceGroup, '-a', $target.account, '--query', "[?name=='$AssignmentId'].{id:id,principalId:principalId,roleDefinitionId:roleDefinitionId,scope:scope}")
}

function Assert-ResetGrant($Grant, [string]$Scope) {
    Assert-ResetCondition ($Grant.principalId -eq $script:ResetTarget.principal -and $Grant.scope -eq $Scope -and ($Grant.roleDefinitionId -split '/')[-1] -eq $script:ResetContributorRole) 'The specified grant is not this operator''s scores-container Data Contributor assignment; it will not be touched.'
}

function Assert-ResetPrivatePath([string]$Path) {
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $Path
    Assert-ResetCondition ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq $sid.Value) 'Backup ownership is not the current Windows user.'
    $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    $allowed = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' })
    Assert-ResetCondition ($allowed.Count -gt 0 -and @($allowed | Where-Object { $_.IdentityReference.Value -ne $sid.Value }).Count -eq 0) 'Backup permissions are not restricted to the current Windows user.'
}

function New-ResetPrivateDirectory([string]$Path) {
    Assert-ResetCondition (-not (Test-Path -LiteralPath $Path)) 'The backup directory already exists; refusing to reuse it.'
    Assert-ResetCondition (-not ([IO.Path]::GetFullPath($Path).StartsWith($script:ResetRepositoryRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase))) 'The backup must be outside the repository.'
    [void][IO.Directory]::CreateDirectory($Path)
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath $Path -AclObject $acl
    Assert-ResetPrivatePath $Path
}

function Restore-ResetWriter($Writer) {
    if ((Get-ResetWriterState $Writer) -ne 'Running') { Set-ResetWriterRunning $Writer $true }
    Assert-ResetCondition ((Get-ResetWriterState $Writer) -eq 'Running') "Writer $($Writer.name) did not start again."
    $response = Invoke-WebRequest -Uri $Writer.healthUrl -TimeoutSec 60 -MaximumRetryCount 5 -RetryIntervalSec 3
    $health = $response.Content | ConvertFrom-Json
    Assert-ResetCondition ($health.ok -eq $true -and $health.shard -eq $Writer.health.shard -and $health.version -eq $Writer.health.version -and $health.accepting -eq $Writer.health.accepting) "Writer $($Writer.name) has not recovered its original health state."
    foreach ($board in $script:ResetBoards) {
        $mode, $scope = $board -split ':'
        $url = $Writer.healthUrl.Replace('/health', "/leaderboard?mode=$mode&scope=$scope")
        $page = Invoke-WebRequest -Uri $url -TimeoutSec 30 -MaximumRetryCount 3 -RetryIntervalSec 2
        Assert-ResetCondition ($page.StatusCode -eq 200) "Public board $board is unavailable on $($Writer.name)."
    }
    Write-Host "$($Writer.name) restored; all $($script:ResetBoards.Count) public boards returned HTTP 200."
}

function Invoke-NeonfallScoreboardReset {
    [CmdletBinding()]
    param([switch]$Reset, [string]$TemporaryRoleAssignmentId = '')
    $ErrorActionPreference = 'Stop'
    Assert-ResetCondition $IsWindows 'Run this script in PowerShell 7 on Windows so the backup ACL can be verified.'
    [void](Get-Command az -ErrorAction Stop)
    [void](Get-Command node -ErrorAction Stop)
    Set-ResetTarget
    $target = $script:ResetTarget
    $grantId = $TemporaryRoleAssignmentId
    $manageGrant = $false
    $attemptedStops = [System.Collections.Generic.List[object]]::new()
    $cleanupErrors = [System.Collections.Generic.List[string]]::new()
    Push-Location $script:ResetRepositoryRoot
    try {
        $identity = Get-ResetIdentity
        $scope = "$($identity.cosmos.id)/dbs/$($target.database)/colls/$($target.container)"
        $writers = @(Get-ResetWriters | Sort-Object { $_.id })
        Assert-ResetCondition ($writers.Count -gt 0) 'No store writers were identified; review the target manually.'
        if ($Reset) {
            if ($grantId) {
                $grants = @(Get-ResetGrant $grantId)
                Assert-ResetCondition ($grants.Count -eq 1) 'The supplied temporary grant does not exist. Omit that parameter to create a new one.'
                Assert-ResetGrant $grants[0] $scope
                $manageGrant = $true
            } else {
                $grantId = [guid]::NewGuid().ToString()
                $manageGrant = $true
                [void](Invoke-ResetAzure @('cosmosdb', 'sql', 'role', 'assignment', 'create', '-g', $target.resourceGroup, '-a', $target.account, '--role-assignment-id', $grantId, '--role-definition-id', $script:ResetContributorRole, '--principal-id', $target.principal, '--scope', "/dbs/$($target.database)/colls/$($target.container)"))
            }
            Write-Host "Temporary scores-container grant: $grantId (revoked during cleanup, including cancellation)."
            Write-Host 'Keep this terminal open until cleanup completes. Killing the process or losing power can leave the grant or a stopped shard behind.'
        }
        $backupDirectory = Join-Path $env:LOCALAPPDATA "Neonfall\scoreboard-backups\reset-$([DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss'))-$([guid]::NewGuid().ToString('N'))"
        $context = @{ target = $target; boards = $script:ResetBoards; backupPath = (Join-Path $backupDirectory 'scores.json'); waitForGrant = [bool]$Reset }
        $preview = Invoke-ResetCosmos 'preview' $context
        $context.approvedCounts = $preview.counts
        Write-Host "Subscription: $($identity.account.name) [$($target.subscription)]"
        Write-Host "Target: $($target.resourceGroup) / $($target.account)/$($target.database)/$($target.container)"
        foreach ($board in $preview.counts.Keys | Sort-Object) {
            $action = if ($board -in $script:ResetBoards) { 'DELETE' } else { 'KEEP' }
            Write-Host ("{0,-8} {1,-20} {2}" -f $action, $board, $preview.counts[$board])
        }
        foreach ($writer in $writers) {
            Write-Host "Writer: $($writer.id), state=$($writer.state), rooms=$($writer.health.rooms), build=$($writer.health.version)"
        }
        Write-Host "Private backup: $($context.backupPath)"
        Write-Host 'The selected names, scores and replay fingerprints will be removed. Running writers will stop temporarily, disconnecting players and ending their matches.'
        Write-Host 'Local records, Azure resources, billing, existing reader permissions and shard permissions will not change. Legacy partitions are kept.'
        if (-not $Reset) {
            Write-Host 'Preview only. Run with -Reset to enable the temporary grant and confirmation prompt.'
            return
        }
        $phrase = "RESET SCOREBOARD $($target.subscription) $($target.account)/$($target.database)/$($target.container) $($script:ResetBoards -join ',') AND STOP LISTED SHARDS"
        Write-Host "Type exactly: $phrase"
        $answer = Read-Host 'Confirmation (anything else cancels)'
        Assert-ResetCondition ($answer.Trim() -ceq $phrase) 'Cancelled. No scores deleted and no writers stopped.'
        $context.confirmation = $answer.Trim()
        [void](Get-ResetIdentity)
        $currentWriters = @(Get-ResetWriters | Sort-Object { $_.id })
        Assert-ResetCondition (($writers | ConvertTo-Json -Depth 10 -Compress) -ceq ($currentWriters | ConvertTo-Json -Depth 10 -Compress)) 'Writer state, build, accepting status or room counts changed. Cancelled; run again for a fresh preview.'
        foreach ($writer in $writers | Where-Object { $_.state -eq 'Running' }) {
            $attemptedStops.Add($writer)
            Set-ResetWriterRunning $writer $false
            $state = Get-ResetWriterState $writer
            Assert-ResetCondition ($state -eq 'Stopped') "Writer $($writer.name) did not stop; no scores will be deleted."
        }
          Assert-ResetWritersQuiesced $writers
        $context.quiesced = $true
        New-ResetPrivateDirectory $backupDirectory
        $backup = Invoke-ResetCosmos 'capture' $context
        Assert-ResetPrivatePath $context.backupPath
        $context.backupSha256 = (Get-FileHash -LiteralPath $context.backupPath -Algorithm SHA256).Hash
          Assert-ResetWritersQuiesced $writers
        $result = Invoke-ResetCosmos 'delete' $context
        Assert-ResetCondition ($result.verified -eq $true) 'The reset was not verified.'
        Write-Host "Backed up $($backup.backedUp); deleted $($result.deleted); already absent $($result.alreadyAbsent). All $($script:ResetBoards.Count) selected partitions are empty; unselected counts are unchanged."
        Write-Host "Backup retained: $($context.backupPath)"
    } finally {
        foreach ($writer in $attemptedStops) {
            try { Restore-ResetWriter $writer }
            catch { $cleanupErrors.Add("Writer recovery failed for $($writer.id): $($_.Exception.Message)") }
        }
        if ($manageGrant) {
            try {
                $grants = @(Get-ResetGrant $grantId)
                if ($grants.Count -gt 0) {
                    Assert-ResetCondition ($grants.Count -eq 1) 'Unexpected temporary grant inventory.'
                    Assert-ResetGrant $grants[0] $scope
                    [void](Invoke-ResetAzure @('cosmosdb', 'sql', 'role', 'assignment', 'delete', '-g', $target.resourceGroup, '-a', $target.account, '--role-assignment-id', $grantId))
                    Assert-ResetCondition (@(Get-ResetGrant $grantId).Count -eq 0) 'Temporary grant still exists after revocation.'
                }
                Write-Host "Temporary grant revoked: $grantId. Existing reader and shard grants were preserved."
            } catch {
                $cleanupErrors.Add("Temporary access cleanup failed: $($_.Exception.Message)")
                Write-Warning "Revoke only this grant manually: az cosmosdb sql role assignment delete --subscription $($target.subscription) --resource-group $($target.resourceGroup) --account-name $($target.account) --role-assignment-id $grantId"
            }
        }
        Pop-Location
        if ($cleanupErrors.Count -gt 0) { throw ($cleanupErrors -join "`n") }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    Invoke-NeonfallScoreboardReset @PSBoundParameters
}