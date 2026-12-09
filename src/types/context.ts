export type ActivityType = 'stationary' | 'walking' | 'running' | 'cycling' | 'automotive' | 'unknown';

export type ProactivityLevel = 'off' | 'urgent_only' | 'balanced' | 'proactive';

export type PlaceSemanticTag = 'home' | 'office' | 'gym' | 'supermarket' | 'transit' | 'custom' | 'unknown';

export type DevicePermissionSummary = {
  postNotifications?: boolean;
  location?: 'always' | 'foreground' | 'denied';
  calendar?: boolean;
  batteryExempt?: boolean;
  motion?: boolean;
  health?: 'granted' | 'partial' | 'denied' | 'unavailable';
  notificationListener?: boolean;
  usage?: boolean;
  contacts?: boolean;
  microphone?: boolean;
  camera?: boolean;
  accessibility?: boolean;
  sms?: boolean;
  call?: boolean;
  callLog?: boolean;
  phoneState?: boolean;
  photos?: 'granted' | 'limited' | 'denied';
};

export type LiveContextSnapshot = {
  updatedAt?: string;
  timezone?: string;
  location?: {
    precision?: 'off' | 'city' | 'exact';
    city?: string;
    district?: string;
    lat?: number;
    lng?: number;
    accuracyM?: number;
    provider?: string;
    address?: string;
    placeTag?: PlaceSemanticTag;
    placeName?: string;
    isMoving?: boolean;
    fixedAt?: string;
  };
  motion?: {
    currentActivity?: ActivityType;
    activityConfidence?: 'low' | 'medium' | 'high';
    todaySteps?: number;
    sedentaryMinutes?: number;
  };
  health?: {
    lastNightSleepHours?: number;
    restingHeartRate?: number;
    hrvMs?: number;
    stepsToday?: number;
    readinessLevel?: 'low' | 'normal' | 'high';
  };
  device?: {
    batteryLevel?: number;
    isCharging?: boolean;
    lowPowerMode?: boolean;
    networkType?: 'wifi' | 'cellular' | 'offline';
    appState?: 'active' | 'background' | 'inactive';
    audioOutput?: 'speaker' | 'headphones' | 'bluetooth' | 'car_bluetooth' | 'carplay' | 'unknown';
    call?: {
      inCall?: boolean;
      ringing?: boolean;
    };
    isOnPhoneCall?: boolean;
  };
  calendarHint?: {
    isInMeetingNow?: boolean;
    nextEventTitle?: string;
    nextEventStartAt?: string;
  };
  permissions?: DevicePermissionSummary;
};

export type ContextEventEnvelope = {
  eventId: string;
  type: string;
  occurredAt: string;
  payload?: Record<string, unknown>;
  snapshotDelta?: LiveContextSnapshot;
};
