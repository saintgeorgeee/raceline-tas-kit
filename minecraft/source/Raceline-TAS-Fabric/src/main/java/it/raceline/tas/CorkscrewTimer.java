package it.raceline.tas;

import java.util.Locale;

final class CorkscrewTimer {
    private static final double TIMING_X = 25804;
    private double previousX;
    private double previousZ;
    private double start = Double.NaN;
    private double finish = Double.NaN;
    private int winding;
    private boolean checkpoint;

    static boolean atSpawn(double x, double z) {
        return Math.hypot(x - 25972.037139886717, z - 1554.9329005784239) <= 1;
    }

    CorkscrewTimer(double x, double z) {
        previousX = x;
        previousZ = z;
    }

    boolean sample(int tick, double x, double z) {
        if (finished()) return false;
        if (previousX > TIMING_X && x <= TIMING_X) {
            double fraction = (TIMING_X - previousX) / (x - previousX);
            double crossingZ = previousZ + (z - previousZ) * fraction;
            if (crossingZ >= 1541 && crossingZ <= 1556) {
                double crossingTick = tick - 1 + fraction;
                if (!started()) start = crossingTick;
                else if (checkpoint && winding == 1) {
                    finish = crossingTick;
                    return true;
                }
            }
        }
        if (started()) {
            if ((previousX < 26050) != (x < 26050)) {
                double fraction = (26050 - previousX) / (x - previousX);
                if (previousZ + (z - previousZ) * fraction < 1530) {
                    winding += x >= 26050 ? 1 : -1;
                }
            }
            checkpoint |= Math.hypot(x - 26280, z - 1223) <= 23;
        }
        previousX = x;
        previousZ = z;
        return false;
    }

    boolean started() { return !Double.isNaN(start); }

    boolean finished() { return !Double.isNaN(finish); }

    String time(int tick) {
        long millis = Math.round(((finished() ? finish : tick) - start) * 50);
        return String.format(Locale.ROOT, "%d:%02d.%03d",
            millis / 60_000, millis / 1000 % 60, millis % 1000);
    }
}
