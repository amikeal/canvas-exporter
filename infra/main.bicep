// canvas-exporter infrastructure: Function App (Flex Consumption, Node 22) with a
// system-assigned managed identity; Storage with shared-key access disabled;
// Key Vault (RBAC) for secrets; Application Insights.
//
// Secrets are NOT created here (they would land in deployment history). Create
// them out of band; see README "Secrets".

targetScope = 'resourceGroup'

@description('Short lowercase prefix for resource names.')
@minLength(3)
@maxLength(11)
param baseName string = 'canvasexp'

param location string = resourceGroup().location

@description('Canvas origin, e.g. https://canvas.example.edu')
param canvasBaseUrl string

@description('Canvas root account id.')
param canvasAccountId string = '1'

@description('Comma-separated Canvas enrollment term ids to export.')
param canvasTermIds string

@description('Google Workspace domain; sharing is only granted inside it.')
param googleDomain string

@description('NCRONTAB (UTC). Default: Sundays 06:00.')
param harvestSchedule string = '0 0 6 * * 0'

@description('Exports kept per course folder.')
param retentionCount int = 4

@description('Courses started per minute (spreads load on Canvas).')
param startsPerMinute int = 10

@description('Use Canvas OAuth (developer key with enforced scopes) instead of a static token.')
param canvasUseOAuth bool = true

@description('Also store a gradebook CSV (student records) next to each export. Needs the extra Canvas scopes and role permissions in the README.')
param gradesEnabled bool = false

param maximumInstanceCount int = 40
param instanceMemoryMB int = 2048

var suffix = uniqueString(resourceGroup().id, baseName)
var storageName = take('${baseName}${suffix}', 24)
var kvName = take('${baseName}-kv-${suffix}', 24)
var appName = '${baseName}-func-${suffix}'
var deployContainer = 'deployments'

// ---- monitoring ---------------------------------------------------------

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${baseName}-logs-${suffix}'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 90
  }
}

resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${baseName}-ai-${suffix}'
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logs.id
    DisableLocalAuth: false
  }
}

// ---- storage (host state, queue, tables, deployment package) -------------

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowSharedKeyAccess: false
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    defaultToOAuthAuthentication: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource deployments 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: deployContainer
}

// ---- key vault ----------------------------------------------------------

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: kvName
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
    publicNetworkAccess: 'Enabled'
  }
}

var kvRef = (secret string) => '@Microsoft.KeyVault(VaultName=${vault.name};SecretName=${secret})'

var canvasAuthSettings = canvasUseOAuth
  ? [
      { name: 'CANVAS_CLIENT_ID', value: kvRef('canvas-client-id') }
      { name: 'CANVAS_CLIENT_SECRET', value: kvRef('canvas-client-secret') }
      { name: 'CANVAS_REFRESH_TOKEN', value: kvRef('canvas-refresh-token') }
    ]
  : [
      { name: 'CANVAS_TOKEN', value: kvRef('canvas-token') }
    ]

// ---- function app -------------------------------------------------------

resource plan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: '${baseName}-plan-${suffix}'
  location: location
  kind: 'functionapp'
  sku: { name: 'FC1', tier: 'FlexConsumption' }
  properties: { reserved: true }
}

resource app 'Microsoft.Web/sites@2024-04-01' = {
  name: appName
  location: location
  kind: 'functionapp,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    keyVaultReferenceIdentity: 'SystemAssigned'
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${storage.properties.primaryEndpoints.blob}${deployContainer}'
          authentication: { type: 'SystemAssignedIdentity' }
        }
      }
      scaleAndConcurrency: {
        maximumInstanceCount: maximumInstanceCount
        instanceMemoryMB: instanceMemoryMB
      }
      runtime: { name: 'node', version: '22' }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      appSettings: concat(
        [
          // Identity-based connection: no storage keys anywhere.
          { name: 'AzureWebJobsStorage__accountName', value: storage.name }
          { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: insights.properties.ConnectionString }
          { name: 'HARVEST_SCHEDULE', value: harvestSchedule }
          { name: 'CANVAS_BASE_URL', value: canvasBaseUrl }
          { name: 'CANVAS_ACCOUNT_ID', value: canvasAccountId }
          { name: 'CANVAS_TERM_IDS', value: canvasTermIds }
          { name: 'GOOGLE_DOMAIN', value: googleDomain }
          { name: 'GOOGLE_CLIENT_ID', value: kvRef('google-client-id') }
          { name: 'GOOGLE_CLIENT_SECRET', value: kvRef('google-client-secret') }
          { name: 'GOOGLE_REFRESH_TOKEN', value: kvRef('google-refresh-token') }
          { name: 'RETENTION_COUNT', value: string(retentionCount) }
          { name: 'STARTS_PER_MINUTE', value: string(startsPerMinute) }
          { name: 'GRADES_ENABLED', value: gradesEnabled ? 'true' : 'false' }
        ],
        canvasAuthSettings
      )
    }
  }
}

// No basic-auth publishing (FTP/SCM); deploy with Entra ID.
resource ftpPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2024-04-01' = {
  parent: app
  name: 'ftp'
  properties: { allow: false }
}

resource scmPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2024-04-01' = {
  parent: app
  name: 'scm'
  properties: { allow: false }
}

// ---- least-privilege role assignments for the app's managed identity ------

var roles = {
  blobDataOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b' // host leases + deployment package
  queueDataContributor: '974c5e8b-45b9-4653-ba55-5f855dd0fb88' // job queue
  tableDataContributor: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3' // drive map + run log
  kvSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6' // read secrets only
}

resource storageRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for role in [roles.blobDataOwner, roles.queueDataContributor, roles.tableDataContributor]: {
    scope: storage
    name: guid(storage.id, app.id, role)
    properties: {
      principalId: app.identity.principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role)
    }
  }
]

resource vaultRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(vault.id, app.id, roles.kvSecretsUser)
  properties: {
    principalId: app.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.kvSecretsUser)
  }
}

output functionAppName string = app.name
output keyVaultName string = vault.name
output storageAccountName string = storage.name
