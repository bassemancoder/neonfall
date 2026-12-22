// The operations dashboard, kept in its own deployment stack (`dashboard`) so editing it never
// changes, redeploys or restarts the main stack. Recreate it with `npm run dashboard:deploy`.

@description('Prefix shared with infra/main.bicep; the log workspace it reads is "<name>-logs".')
param name string = loadJsonContent('../deploy.json').name

@description('Region of the workbook resource; the log workspace lives in the same one.')
param location string = loadJsonContent('../deploy.json').location

param dashboard object = loadJsonContent('dashboard.json')

resource logWorkspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' existing = {
  name: '${name}-logs'
}

// A fixed id, so every deployment replaces the same workbook instead of adding another.
resource workbook 'Microsoft.Insights/workbooks@2023-06-01' = {
  name: guid(resourceGroup().id, 'neonfall-operations-dashboard')
  location: location
  kind: 'shared'
  properties: {
    displayName: dashboard.displayName
    category: 'workbook'
    sourceId: logWorkspace.id
    serializedData: replace(loadTextContent('dashboard.workbook.json'), '__RESOURCE_GROUP__', resourceGroup().name)
  }
}

output workbookId string = workbook.id
