export function deskIdentity(dev: boolean) {
  return dev
    ? { name: "YC Desk Dev", id: "com.yc.desk.dev", dir: "yc-desk-dev" }
    : { name: "YC Desk", id: "com.yc.desk", dir: "yc-desk" };
}
