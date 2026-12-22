param prefix string
param adminPublicKey string
param settings object = loadJsonContent('deploy.json').loadTest

var tags = { purpose: 'neonfall-loadtest', run: prefix, retention: 'retain-deallocated' }

resource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: '${prefix}-nsg'
  location: settings.location
  tags: tags
  properties: {
    securityRules: [
      {
        name: 'private-coordinator'
        properties: {
          priority: 100
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourcePortRange: '*'
          destinationPortRange: string(settings.coordinatorPort)
          sourceAddressPrefix: settings.subnetPrefix
          destinationAddressPrefix: settings.coordinatorAddress
        }
      }
      {
        name: 'deny-other-inbound'
        properties: {
          priority: 200
          direction: 'Inbound'
          access: 'Deny'
          protocol: '*'
          sourcePortRange: '*'
          destinationPortRange: '*'
          sourceAddressPrefix: '*'
          destinationAddressPrefix: '*'
        }
      }
    ]
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '${prefix}-vnet'
  location: settings.location
  tags: tags
  properties: {
    addressSpace: { addressPrefixes: [settings.vnetPrefix] }
    subnets: [{
      name: 'workers'
      properties: {
        addressPrefix: settings.subnetPrefix
        defaultOutboundAccess: false
        networkSecurityGroup: { id: nsg.id }
      }
    }]
  }
}

resource ips 'Microsoft.Network/publicIPAddresses@2024-05-01' = [for index in range(0, settings.workers): {
  name: '${prefix}-ip-${index}'
  location: settings.location
  tags: tags
  sku: { name: 'Standard', tier: 'Regional' }
  properties: { publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4' }
}]

resource nics 'Microsoft.Network/networkInterfaces@2024-05-01' = [for index in range(0, settings.workers): {
  name: '${prefix}-nic-${index}'
  location: settings.location
  tags: tags
  properties: {
    ipConfigurations: [{
      name: 'primary'
      properties: {
        privateIPAllocationMethod: 'Static'
        privateIPAddress: settings.workerAddresses[index]
        subnet: { id: resourceId('Microsoft.Network/virtualNetworks/subnets', vnet.name, 'workers') }
        publicIPAddress: { id: ips[index].id }
      }
    }]
  }
}]

resource vms 'Microsoft.Compute/virtualMachines@2024-07-01' = [for index in range(0, settings.workers): {
  name: '${prefix}-vm-${index}'
  location: settings.location
  tags: tags
  properties: {
    hardwareProfile: { vmSize: settings.vmSize }
    storageProfile: {
      imageReference: settings.image
      osDisk: {
        name: '${prefix}-disk-${index}'
        createOption: 'FromImage'
        diskSizeGB: settings.diskGiB
        deleteOption: 'Detach'
        managedDisk: { storageAccountType: settings.diskType }
      }
    }
    osProfile: {
      computerName: 'load-${index}'
      adminUsername: settings.adminUsername
      linuxConfiguration: {
        disablePasswordAuthentication: true
        provisionVMAgent: true
        ssh: { publicKeys: [{ path: '/home/loadtest/.ssh/authorized_keys', keyData: adminPublicKey }] }
      }
    }
    networkProfile: { networkInterfaces: [{ id: nics[index].id, properties: { primary: true, deleteOption: 'Detach' } }] }
    diagnosticsProfile: { bootDiagnostics: { enabled: false } }
  }
}]

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'nfload${uniqueString(resourceGroup().id)}'
  location: settings.location
  tags: tags
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    supportsHttpsTrafficOnly: true
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: true
    accessTier: 'Hot'
  }
}
resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}
resource container 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: 'benchmark'
  properties: { publicAccess: 'None' }
}

output workers array = [for index in range(0, settings.workers): { name: vms[index].name, ip: ips[index].properties.ipAddress }]
output storageName string = storage.name
output coordinator string = 'http://${settings.coordinatorAddress}:${settings.coordinatorPort}'