import { ShareIntentProvider } from 'expo-share-intent';
import { StatusBar } from 'expo-status-bar';
import { Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AuthProvider, useAuth } from './auth/AuthProvider';
import { LangProvider } from './i18n/LangProvider';
import { RootNavigator } from './navigation/RootNavigator';
import { CaptureTrackerProvider } from './state/CaptureTrackerProvider';
import { ItemsProvider } from './state/ItemsProvider';
import { ThemeProvider } from './theme/ThemeProvider';
import { useTheme } from './theme/useTheme';

function Shell() {
  const { mode } = useTheme();
  return (
    <>
      <RootNavigator />
      <StatusBar style={mode === 'dark' ? 'light' : 'dark'} />
    </>
  );
}

// Keying the provider by user id remounts the list and routes when the
// account changes, while an ordinary token refresh keeps the same subtree.
function AccountBoundary() {
  const { session } = useAuth();
  return (
    <ItemsProvider key={session?.user.id ?? 'signed-out'}>
      <CaptureTrackerProvider>
        <Shell />
      </CaptureTrackerProvider>
    </ItemsProvider>
  );
}

// Provider order: safe area -> share intent -> theme (fonts) -> language -> data -> navigation.
export function App() {
  return (
    <SafeAreaProvider>
      <ShareIntentProvider options={{ resetOnBackground: false, disabled: Platform.OS !== 'ios' }}>
        <ThemeProvider>
          <LangProvider>
            <AuthProvider>
              <AccountBoundary />
            </AuthProvider>
          </LangProvider>
        </ThemeProvider>
      </ShareIntentProvider>
    </SafeAreaProvider>
  );
}
