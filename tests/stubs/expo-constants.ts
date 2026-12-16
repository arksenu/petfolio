import config from "../../app.config";

export const ExecutionEnvironment = {
  Bare: "bare",
  Standalone: "standalone",
  StoreClient: "storeClient",
};

const constants = {
  executionEnvironment: ExecutionEnvironment.Standalone,
  expoConfig: config,
  appOwnership: null,
  linkingUri: "",
};

export default constants;
