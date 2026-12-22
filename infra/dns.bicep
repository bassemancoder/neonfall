@description('Existing DNS zone that hosts the domain.')
param dnsZoneName string

@description('Record name relative to the zone, e.g. "neonfall" or "s0.neonfall".')
param recordName string

@description('Hostname the CNAME points at.')
param target string

/**
 * Container Apps verifies ownership through this id (asuid.<record>); Static Web Apps does not
 * need it and passes an empty string, which skips the TXT record.
 */
param verificationId string = ''

resource zone 'Microsoft.Network/dnsZones@2018-05-01' existing = {
  name: dnsZoneName
}

resource cname 'Microsoft.Network/dnsZones/CNAME@2018-05-01' = {
  parent: zone
  name: recordName
  properties: {
    TTL: 3600
    CNAMERecord: {
      cname: target
    }
  }
}

resource asuid 'Microsoft.Network/dnsZones/TXT@2018-05-01' = if (!empty(verificationId)) {
  parent: zone
  name: 'asuid.${recordName}'
  properties: {
    TTL: 3600
    TXTRecords: [
      {
        value: [verificationId]
      }
    ]
  }
}
