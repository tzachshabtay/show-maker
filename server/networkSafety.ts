import { BlockList, isIP } from "node:net";

const blockedNetworks = new BlockList();
blockedNetworks.addSubnet("0.0.0.0", 8, "ipv4");
blockedNetworks.addSubnet("10.0.0.0", 8, "ipv4");
blockedNetworks.addSubnet("100.64.0.0", 10, "ipv4");
blockedNetworks.addSubnet("127.0.0.0", 8, "ipv4");
blockedNetworks.addSubnet("169.254.0.0", 16, "ipv4");
blockedNetworks.addSubnet("172.16.0.0", 12, "ipv4");
blockedNetworks.addSubnet("192.0.0.0", 24, "ipv4");
blockedNetworks.addSubnet("192.0.2.0", 24, "ipv4");
blockedNetworks.addSubnet("192.168.0.0", 16, "ipv4");
blockedNetworks.addSubnet("198.18.0.0", 15, "ipv4");
blockedNetworks.addSubnet("198.51.100.0", 24, "ipv4");
blockedNetworks.addSubnet("203.0.113.0", 24, "ipv4");
blockedNetworks.addSubnet("224.0.0.0", 4, "ipv4");
blockedNetworks.addSubnet("240.0.0.0", 4, "ipv4");
blockedNetworks.addSubnet("::", 128, "ipv6");
blockedNetworks.addSubnet("::1", 128, "ipv6");
blockedNetworks.addSubnet("64:ff9b::", 96, "ipv6");
blockedNetworks.addSubnet("64:ff9b:1::", 48, "ipv6");
blockedNetworks.addSubnet("100::", 64, "ipv6");
blockedNetworks.addSubnet("2001:db8::", 32, "ipv6");
blockedNetworks.addSubnet("fc00::", 7, "ipv6");
blockedNetworks.addSubnet("fe80::", 10, "ipv6");
blockedNetworks.addSubnet("ff00::", 8, "ipv6");

export function isPrivateNetworkAddress(value: string) {
  const address = value.toLowerCase().replace(/^\[|\]$/g, "").split("%", 1)[0] ?? "";
  const mappedIpv4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  if (mappedIpv4) return isPrivateNetworkAddress(mappedIpv4);
  const family = isIP(address);
  if (!family) return false;
  return blockedNetworks.check(address, family === 4 ? "ipv4" : "ipv6");
}

export function isPublicIpAddress(value: string) {
  return isIP(value) !== 0 && !isPrivateNetworkAddress(value);
}
