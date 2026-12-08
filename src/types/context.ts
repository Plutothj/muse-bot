export type ActivityType = 'stationary' | 'walking' | 'running' | 'cycling' | 'automotive' | 'unknown';

export type ProactivityLevel = 'off' | 'urgent_only' | 'balanced' | 'proactive';

export type PlaceSemanticTag = 'home' | 'office' | 'gym' | 'supermarket' | 'transit' | 'custom' | 'unknown';

export type LiveContextSnapshot = {
  updatedAt?: string;
  timezone?: string;
  location?: {
    precision?: 'off' | 'city' | 'exact';
    city?: string;
    district?: string;
    lat?: number;
    lng?: number;
    placeTag?: PlaceSemanticTag;
    placeName?: string;
    isMoving?: boolean;
  };
  motion?: {
    currentActivity?: ActivityType;
    activityConfidence?: 'low' | 'medium' | 'high';
    todaySteps?: number;
    sedentaryMinutes?: number;
  };
  health?: {
    lastNightSleepHours?: number;
    hrvMs?: number;
    readinessLevel?: 'low' | 'normal' | 'high';
  };
  device?: {
    batteryLevel?: number;
    isCharging?: boolean;
    lowPowerMode?: boolean;
    networkType?: 'wifi' | 'cellular' | 'offline';
    appState?: 'active' | 'background' | 'inactive';
    audioOutput?: 'speaker' | 'headphones' | 'carplay' | 'unknown';
  };
  calendarHint?: {
    isInMeetingNow?: boolean;
    nextEventTitle?: string;
    nextEventStartAt?: string;
  };
};

export type ContextEventEnvelope = {
  eventId: string;
  type: string;
  occurredAt: string;
  payload?: Record<string, unknown>;
  snapshotDelta?: LiveContextSnapshot;
};
