declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./src/index");
    durableNamespaces: "Hub";
  }
  interface Env {
    HUB: DurableObjectNamespace<import("./src/hub").Hub>;
  }
}
