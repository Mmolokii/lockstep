import { useSyncExternalStore } from "react";

const never = () => () => {};

/**
 * False until this page's JavaScript runs. A form sent before that is sent by
 * the browser itself, which puts its fields in the URL, so keep its button
 * disabled until then.
 */
export const useReady = () =>
  useSyncExternalStore(
    never,
    () => true,
    () => false,
  );
