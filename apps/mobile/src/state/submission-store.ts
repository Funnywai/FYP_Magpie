import * as SecureStore from 'expo-secure-store';

import { createSubmissionStore, type SubmissionStore } from './submission-store-core';

export const secureSubmissionStore: SubmissionStore = createSubmissionStore({
  get: (key) => SecureStore.getItemAsync(key),
  set: (key, value) => SecureStore.setItemAsync(key, value),
  remove: (key) => SecureStore.deleteItemAsync(key),
});
