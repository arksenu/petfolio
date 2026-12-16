/**
 * Re-exports the real createURL implementation shipped with expo-auth-session's
 * expo-linking 7.1.7, without loading that package's native ExpoLinking module.
 */
export { createURL, parse } from "../../node_modules/expo-auth-session/node_modules/expo-linking/build/createURL.js";
