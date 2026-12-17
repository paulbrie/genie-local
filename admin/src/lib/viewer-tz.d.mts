export declare const TZ_OPTION: "@spiridus-tz";
export declare function validZone(name: unknown): string | null;
export declare function browserZone(): string | null;
export declare function zoneOptionArgs(target: string | null | undefined, zone: unknown): string[] | null;
export declare function zoneKeeper(run: (argv: string[]) => void): (target: string | null | undefined, zone: unknown) => boolean;
