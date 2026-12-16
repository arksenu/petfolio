const React = require("react");

function host(type) {
  return function Host(props) {
    return React.createElement(type, props);
  };
}

const reactNative = {
  Platform: {
    OS: "ios",
    select(options) {
      return options.ios ?? options.default;
    },
  },
  StyleSheet: {
    create(styles) {
      return styles;
    },
    hairlineWidth: 1,
  },
  Text: host("Text"),
  View: host("View"),
  TouchableOpacity: host("TouchableOpacity"),
  ScrollView: host("ScrollView"),
  Modal: host("Modal"),
  ActivityIndicator: host("ActivityIndicator"),
  Alert: {
    alert(title, message, buttons) {
      if (typeof globalThis.__petfolioAlert === "function") {
        return globalThis.__petfolioAlert(title, message, buttons);
      }
      return undefined;
    },
  },
  useColorScheme: () => "light",
  TurboModuleRegistry: {
    get: () => null,
    getEnforcing() {
      throw new Error("native module unavailable in tests");
    },
  },
  NativeModules: {},
  Linking: {
    addEventListener: () => ({ remove() {} }),
    removeEventListener() {},
    getInitialURL: async () => null,
    openURL: async () => undefined,
    canOpenURL: async () => false,
  },
  Appearance: {
    getColorScheme: () => "light",
    addChangeListener: () => ({ remove() {} }),
    setColorScheme() {},
  },
};

module.exports = reactNative;
