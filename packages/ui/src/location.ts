import * as Location from 'expo-location';
import { validateLocationFix } from '@market/core';

export async function requestLocation() {
  const permission = await Location.requestForegroundPermissionsAsync();
  if (permission.status !== 'granted') throw new Error('Location permission is needed to check delivery. Please allow location access and try again.');
  const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  return validateLocationFix({ latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy ?? Infinity, capturedAtISO: new Date(position.timestamp).toISOString() });
}

/**
 * The phone's position only when location is ALREADY allowed (never asks), for choosing the cart's starting address (#188).
 * A recent cached fix is fine; a fix too rough to tell 500 m apart, a denied or undecided permission, or any failure gives null.
 */
export async function grantedLocation(maxAgeMs = 5 * 60_000, maxAccuracyM = 500): Promise<{ latitude: number; longitude: number } | null> {
  try {
    if ((await Location.getForegroundPermissionsAsync()).status !== 'granted') return null;
    const position = await Location.getLastKnownPositionAsync({ maxAge: maxAgeMs })
      ?? await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced, maximumAge: maxAgeMs, timeout: 1000 } as Location.LocationOptions);
    const { latitude, longitude, accuracy } = position.coords;
    return Number.isFinite(latitude) && Number.isFinite(longitude) && (accuracy ?? Infinity) <= maxAccuracyM ? { latitude, longitude } : null;
  } catch { return null; }
}
