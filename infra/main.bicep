@description('Base name for every resource in this deployment.')
param name string = loadJsonContent('deploy.json').name

@description('Region for Cosmos, the log workspace and the shard identity.')
param location string = loadJsonContent('deploy.json').location

@description('Static Web Apps runs in a few regions only; content is edge-served regardless.')
@allowed(['centralus', 'eastus2', 'westus2', 'westeurope', 'eastasia'])
param siteLocation string = 'eastus2'

// A Container Apps environment, and the managed certificates issued in it, belongs to one region.
@description('Shards to deploy, keyed by id: region. Each shard gets its own Container Apps environment.')
param shardLocations object = loadJsonContent('deploy.json').shardLocations

@description('Permanent apps per shard, keyed by instance: bootstrap (may create a missing owner record) and pairsWith.')
param shardAppRoles object = loadJsonContent('deploy.json').shardApps

@description('Every shard container app: cpu (vCPU), memory and cooldownSeconds before an idle app scales to zero.')
param shardContainer object = loadJsonContent('deploy.json').shardContainer

@description('Existing registry the shard images come from: name, resourceGroup and repository.')
param registry object = loadJsonContent('deploy.json').registry

@description('Image per container app name. The deploy passes an existing app\'s running image, so a template change never replaces it, and the new image for an app it creates.')
param shardImages object

@description('Account settings from the private production auth file: Google client, session key, origins and cookie domain.')
@secure()
param accountSettings object

@description('The shard whose apps run Google sign-in; the other shards only verify sessions.')
param authShard int = 0

@description('Log Analytics workspace for shard logs: retentionInDays, dailyQuotaGb and the Container Apps categories sent.')
param logAnalytics object = loadJsonContent('deploy.json').logAnalytics

@description('Daily tournament slot (jst, utc, est) to the shard that hosts it, ideally the one in that region.')
param tournamentSlots object = loadJsonContent('deploy.json').tournamentSlots

@description('Origins allowed to call the server. Defaults to the site\'s own hostnames.')
param allowedOrigins string = ''

@description('Resource group holding the existing DNS zone of siteHost.')
param dnsResourceGroup string = loadJsonContent('deploy.json').dnsResourceGroup

@description('The site host, <label>.<zone>: the label becomes the site record in the existing Azure DNS zone <zone>, and every shard app answers at s<id>-<instance>.<siteHost>.')
param siteHost string = loadJsonContent('deploy.json').siteHost

var dnsLabel = split(siteHost, '.')[0]
var dnsZoneName = substring(siteHost, length(dnsLabel) + 1)
var shardIds = [for shard in items(shardLocations): int(shard.key)]
var shardRegion = [for shard in items(shardLocations): shard.value]
// Every room code stays valid on both apps of a shard.
var roomNamespace = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
// Every shard learns the whole mapping, so any of them can say where a tournament is hosted.
var tournamentSlotSetting = join(map(items(tournamentSlots), slot => '${slot.key}=${slot.value}'), ',')
var registryServer = '${registry.name}.azurecr.io'
var containerPort = 8080

/*
 * Every shard gets each app in shardAppRoles in its environment. At most one runs at a time; a
 * deploy starts the stopped one, hands the games over and stops the other. A stopped app, like a
 * running one with no replica, costs nothing.
 */
var shardApps = flatten(map(range(0, length(shardIds)), shardIndex => map(items(shardAppRoles), role => {
  shard: shardIds[shardIndex]
  shardIndex: shardIndex
  instance: role.key
  appName: '${name}-s${shardIds[shardIndex]}-${role.key}'
  dnsRecord: 's${shardIds[shardIndex]}-${role.key}.${dnsLabel}'
  host: 's${shardIds[shardIndex]}-${role.key}.${siteHost}'
  bootstrap: role.value.bootstrap
  peer: {
    shard: shardIds[shardIndex]
    instance: role.value.pairsWith
    partition: 's${shardIds[shardIndex]}'
    url: 'https://s${shardIds[shardIndex]}-${role.value.pairsWith}.${siteHost}'
  }
})))

var databaseName = 'neonfall'
var containerName = 'scores'

/*
 * Serverless: the leaderboards are 200 rows per board and read far more often than they
 * are written, so provisioned throughput would be paying for capacity nobody uses.
 */
resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-05-15' = {
  name: '${name}-db'
  location: location
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    capabilities: [{ name: 'EnableServerless' }]
    enableAutomaticFailover: true
    // Keys are never issued: the shards authenticate with their managed identity.
    disableLocalAuth: true
    minimalTlsVersion: 'Tls12'
    consistencyPolicy: {
      defaultConsistencyLevel: 'Session'
    }
    locations: [
      {
        locationName: location
        failoverPriority: 0
        isZoneRedundant: false
      }
    ]
  }
}

resource database 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-05-15' = {
  parent: cosmos
  name: databaseName
  properties: {
    resource: {
      id: databaseName
    }
  }
}

/*
 * Partitioned by board, so every read and every trim is a single partition query. The
 * composite indexes are what let those queries order by rank and break ties on recency.
 */
resource scores 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: database
  name: containerName
  properties: {
    resource: {
      id: containerName
      defaultTtl: -1
      partitionKey: {
        paths: ['/leaderboardId']
        kind: 'Hash'
      }
      indexingPolicy: {
        indexingMode: 'consistent'
        automatic: true
        includedPaths: [{ path: '/*' }]
        excludedPaths: [{ path: '/"_etag"/?' }]
        compositeIndexes: [
          [
            { path: '/leaderboardId', order: 'ascending' }
            { path: '/score', order: 'descending' }
            { path: '/createdAt', order: 'ascending' }
            { path: '/id', order: 'ascending' }
          ]
          [
            { path: '/leaderboardId', order: 'ascending' }
            { path: '/score', order: 'descending' }
            { path: '/createdAt', order: 'descending' }
          ]
          [
            { path: '/leaderboardId', order: 'ascending' }
            { path: '/elapsedTicks', order: 'ascending' }
            { path: '/createdAt', order: 'descending' }
          ]
        ]
      }
    }
  }
}

/*
 * One identity for every shard app: it exists before any app does, so the first image pull
 * already has its registry role, and the apps share the same Cosmos access.
 */
resource shardIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${name}-shard-identity'
  location: location
}

module registryPull 'registryAccess.bicep' = {
  name: 'registry-pull'
  scope: resourceGroup(registry.resourceGroup)
  params: {
    registryName: registry.name
    principalId: shardIdentity.properties.principalId
  }
}

/*
 * Data plane access, which is separate from the control plane: an owner of the account
 * still cannot read a document without this. 0000...0002 is the built-in Data Contributor.
 */
resource shardData 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-05-15' = {
  parent: cosmos
  name: guid(cosmos.id, shardIdentity.id, 'data-contributor')
  properties: {
    roleDefinitionId: '${cosmos.id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002'
    principalId: shardIdentity.properties.principalId
    scope: cosmos.id
  }
}

/*
 * Searchable history for every shard. Retention inside the included 31 days and a daily cap under
 * the free monthly ingestion keep it free; past the cap, ingestion pauses until the next UTC day.
 */
resource logWorkspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${name}-logs'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: logAnalytics.retentionInDays
    workspaceCapping: {
      dailyQuotaGb: logAnalytics.dailyQuotaGb
    }
    features: {
      enableLogAccessUsingOnlyResourcePermissions: true
    }
  }
}

// Consumption only: no dedicated profile, so an environment costs nothing while its apps sleep.
resource environments 'Microsoft.App/managedEnvironments@2025-07-01' = [
  for (shardId, index) in shardIds: {
    name: '${name}-env-s${shardId}'
    location: shardRegion[index]
    properties: {
      appLogsConfiguration: {
        destination: 'azure-monitor'
      }
      workloadProfiles: [
        {
          name: 'Consumption'
          workloadProfileType: 'Consumption'
        }
      ]
      zoneRedundant: false
    }
  }
]

resource environmentDiagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = [
  for (shardId, index) in shardIds: {
    name: 'logs-to-workspace'
    scope: environments[index]
    properties: {
      workspaceId: logWorkspace.id
      logs: map(logAnalytics.categories, category => { category: category, enabled: true })
    }
  }
]

resource site 'Microsoft.Web/staticSites@2023-12-01' = {
  name: '${name}-web'
  location: siteLocation
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  properties: {
    stagingEnvironmentPolicy: 'Disabled'
    allowConfigFileUpdates: true
  }
}

var defaultOrigins = 'https://${siteHost},https://${site.properties.defaultHostname}'

// Every record is created first: neither Static Web Apps nor Container Apps will accept a
// hostname until its CNAME, and for Container Apps its asuid TXT, already resolve.
module siteDns 'dns.bicep' = {
  name: 'dns-site'
  scope: resourceGroup(dnsResourceGroup)
  params: {
    dnsZoneName: dnsZoneName
    recordName: dnsLabel
    target: site.properties.defaultHostname
  }
}

module shardDns 'dns.bicep' = [
  for app in shardApps: {
    name: 'dns-${app.appName}'
    scope: resourceGroup(dnsResourceGroup)
    params: {
      dnsZoneName: dnsZoneName
      recordName: app.dnsRecord
      target: '${app.appName}.${environments[app.shardIndex].properties.defaultDomain}'
      verificationId: environments[app.shardIndex].properties.customDomainConfiguration.customDomainVerificationId
    }
  }
]

resource siteDomain 'Microsoft.Web/staticSites/customDomains@2023-12-01' = {
  parent: site
  name: siteHost
  properties: {
    validationMethod: 'cname-delegation'
  }
  dependsOn: [siteDns]
}

/*
 * A room and its running match live in the process that created it, so each app runs at most one
 * replica: a second would split a room's players across processes that cannot see each other. Add
 * shards, never replicas. With no request the app scales to zero after the cooldown; the first
 * request starts it again (browsers wake it, see packages/web/src/net/shardWake.ts).
 */
resource shards 'Microsoft.App/containerApps@2025-07-01' = [
  for (app, index) in shardApps: {
    name: app.appName
    location: shardLocations[string(app.shard)]
    identity: {
      type: 'UserAssigned'
      userAssignedIdentities: {
        '${shardIdentity.id}': {}
      }
    }
    dependsOn: [registryPull, shardDns]
    properties: {
      environmentId: environments[app.shardIndex].id
      workloadProfileName: 'Consumption'
      configuration: {
        activeRevisionsMode: 'Single'
        ingress: {
          external: true
          targetPort: containerPort
          transport: 'auto'
          allowInsecure: false
          traffic: [
            {
              latestRevision: true
              weight: 100
            }
          ]
          // Auto binds the managed certificate below once it is issued, in this one deployment.
          customDomains: [
            {
              name: app.host
              bindingType: 'Auto'
            }
          ]
        }
        registries: [
          {
            server: registryServer
            identity: shardIdentity.id
          }
        ]
        secrets: concat([
          { name: 'auth-session-secret', value: accountSettings.AUTH_SESSION_SECRET }
        ], app.shard == authShard ? [
          { name: 'google-client-secret', value: accountSettings.GOOGLE_CLIENT_SECRET }
        ] : [])
      }
      template: {
        terminationGracePeriodSeconds: 30
        containers: [
          {
            name: 'server'
            image: shardImages[app.appName]
            resources: {
              cpu: shardContainer.cpu
              memory: shardContainer.memory
            }
            env: concat([
              { name: 'PORT', value: string(containerPort) }
              { name: 'SHARD_ID', value: string(app.shard) }
              { name: 'NEONFALL_INSTANCE', value: app.instance }
              { name: 'NEONFALL_PARTITION', value: 's${app.shard}' }
              { name: 'NEONFALL_ROOM_NAMESPACE', value: roomNamespace }
              { name: 'NEONFALL_HANDOVER_PEERS', value: string([app.peer]) }
              // Only the bootstrap app may create a missing ownership record; the other starts as a handover target.
              // Literal strings: ARM's string(bool) yields "True", which the server rejects.
              { name: 'NEONFALL_HANDOVER_BOOTSTRAP_ACTIVE', value: app.bootstrap ? 'true' : 'false' }
              { name: 'ALLOWED_ORIGINS', value: empty(allowedOrigins) ? defaultOrigins : allowedOrigins }
              { name: 'ACCEPTING', value: 'true' }
              { name: 'NEONFALL_TOURNAMENT_SLOTS', value: tournamentSlotSetting }
              // Container Apps ingress appends the client address as the last X-Forwarded-For entry.
              { name: 'TRUST_PROXY', value: 'azure' }
              { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
              { name: 'COSMOS_DATABASE', value: databaseName }
              { name: 'COSMOS_CONTAINER', value: containerName }
              // DefaultAzureCredential picks the user-assigned identity by its client id.
              { name: 'AZURE_CLIENT_ID', value: shardIdentity.properties.clientId }
              { name: 'AUTH_SESSION_SECRET', secretRef: 'auth-session-secret' }
              { name: 'AUTH_SERVER_URL', value: 'https://${app.host}' }
              { name: 'AUTH_ALLOWED_ORIGINS', value: accountSettings.AUTH_ALLOWED_ORIGINS }
              { name: 'AUTH_COOKIE_DOMAIN', value: accountSettings.AUTH_COOKIE_DOMAIN }
            ], app.shard == authShard ? [
              // Every sign-in app shares the site's one callback page, so moving slots needs no Google change.
              { name: 'GOOGLE_CLIENT_ID', value: accountSettings.GOOGLE_CLIENT_ID }
              { name: 'GOOGLE_CLIENT_SECRET', secretRef: 'google-client-secret' }
              { name: 'GOOGLE_REDIRECT_URI', value: accountSettings.GOOGLE_REDIRECT_URI }
            ] : [])
            // /health answers as soon as the server listens, including while it takes its lease.
            probes: [
              {
                type: 'Startup'
                httpGet: {
                  path: '/health'
                  port: containerPort
                }
                periodSeconds: 1
                failureThreshold: 60
                timeoutSeconds: 3
              }
              {
                type: 'Readiness'
                httpGet: {
                  path: '/health'
                  port: containerPort
                }
                periodSeconds: 10
                failureThreshold: 3
                timeoutSeconds: 5
              }
              {
                type: 'Liveness'
                httpGet: {
                  path: '/health'
                  port: containerPort
                }
                periodSeconds: 30
                failureThreshold: 4
                timeoutSeconds: 10
              }
            ]
          }
        ]
        scale: {
          minReplicas: 0
          maxReplicas: 1
          cooldownPeriod: shardContainer.cooldownSeconds
          rules: [
            {
              name: 'http'
              http: {
                metadata: {
                  concurrentRequests: '100'
                }
              }
            }
          ]
        }
      }
    }
  }
]

// Free certificates, validated through the CNAME above and bound by the apps' Auto custom domains.
resource certificates 'Microsoft.App/managedEnvironments/managedCertificates@2025-07-01' = [
  for (app, index) in shardApps: {
    parent: environments[app.shardIndex]
    name: 'cert-s${app.shard}-${app.instance}'
    location: shardLocations[string(app.shard)]
    properties: {
      subjectName: app.host
      domainControlValidation: 'CNAME'
    }
    dependsOn: [shards[index]]
  }
]

@description('Both apps of every shard, for the deploy script and the browser shard map.')
output shardInstances array = [
  for app in shardApps: {
    shard: app.shard
    instance: app.instance
    appName: app.appName
    url: 'https://${app.host}'
    partition: 's${app.shard}'
    namespace: roomNamespace
    region: shardLocations[string(app.shard)]
  }
]

output siteUrl string = 'https://${siteHost}'
output siteDefaultUrl string = 'https://${site.properties.defaultHostname}'
