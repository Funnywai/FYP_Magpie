import {
  createNavigationContainerRef,
  DefaultTheme,
  NavigationContainer,
  type Theme,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { useShareIntentContext } from 'expo-share-intent';
import { useEffect, useMemo } from 'react';
import { ActivityIndicator, View } from 'react-native';

import { useAuth } from '../auth/AuthProvider';
import { useLang } from '../i18n/LangProvider';
import { DetailScreen } from '../screens/DetailScreen';
import { ShareScreen } from '../screens/ShareScreen';
import { LoginScreen } from '../screens/auth/LoginScreen';
import { SignupScreen } from '../screens/auth/SignupScreen';
import { sharedUrlFromIntent } from '../state/share-intent';
import { motion } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { TabNavigator } from './TabNavigator';
import type { RootParamList } from './types';

const Stack = createNativeStackNavigator<RootParamList>();
export const navigationRef = createNavigationContainerRef<RootParamList>();

function ShareIntentBridge() {
  const { status } = useAuth();
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntentContext();
  const url = sharedUrlFromIntent(shareIntent);

  useEffect(() => {
    if (status !== 'signedIn' || !hasShareIntent) return;
    if (url === null) {
      resetShareIntent();
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const navigate = () => {
      const routeNames = navigationRef.isReady()
        ? navigationRef.getRootState()?.routeNames
        : undefined;
      if (routeNames === undefined || !routeNames.includes('Share')) {
        attempt += 1;
        if (attempt < 100) timer = setTimeout(navigate, 50);
        return;
      }
      navigationRef.navigate('Share', { url });
      resetShareIntent();
    };

    timer = setTimeout(navigate, 0);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [hasShareIntent, resetShareIntent, status, url]);

  return null;
}

export function RootNavigator() {
  const { colors, mode, reduceMotion } = useTheme();
  const { status } = useAuth();
  const { s } = useLang();
  // Map our tokens onto React Navigation's theme so its containers never flash default colours.
  // Memoised so NavigationContainer does not re-theme on every render.
  const theme = useMemo<Theme>(
    () => ({ ...DefaultTheme, dark: mode === 'dark', colors: { ...DefaultTheme.colors, background: colors.background, card: colors.surface, text: colors.text, border: colors.ink, primary: colors.accentText } }),
    [colors, mode],
  );

  if (status === 'loading') {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.background }}>
        <ActivityIndicator color={colors.accentText} accessibilityLabel={s.loading} />
      </View>
    );
  }

  return (
    <>
      <ShareIntentBridge />
      <NavigationContainer ref={navigationRef} theme={theme}>
        {/* Transitions use the 180ms token and switch off with Reduce Motion. */}
        <Stack.Navigator
          screenOptions={{ headerShown: false, animation: reduceMotion ? 'none' : 'slide_from_right', animationDuration: motion.transition, contentStyle: { backgroundColor: colors.background } }}
        >
          {status === 'signedOut' ? (
            <>
              <Stack.Screen name="Login" component={LoginScreen} />
              <Stack.Screen name="Signup" component={SignupScreen} />
            </>
          ) : (
            <>
              <Stack.Screen name="Main" component={TabNavigator} />
              <Stack.Screen name="Detail" component={DetailScreen} />
              {/* The sheet animates itself, so the route itself is transparent and instant. */}
              <Stack.Screen name="Share" component={ShareScreen} options={{ presentation: 'transparentModal', animation: 'none', contentStyle: { backgroundColor: 'transparent' } }} />
            </>
          )}
        </Stack.Navigator>
      </NavigationContainer>
    </>
  );
}
