package cn.gdut.connect;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteException;
import android.database.sqlite.SQLiteOpenHelper;
import java.util.ArrayList;
import java.util.List;

final class RecoveryHistory extends SQLiteOpenHelper {
    static final String ACTIVE = "active";
    static final String VERIFIED = "verified";
    static final String WAITING = "waiting";
    static final String BLOCKED = "blocked";
    static final String INTERRUPTED = "interrupted";
    private static final String ROUND_COLUMNS = "id, started, ended, retries, state, detail";
    private static RecoveryHistory instance;

    static synchronized RecoveryHistory get(Context context) {
        if (instance == null) instance = new RecoveryHistory(context.getApplicationContext());
        return instance;
    }

    private RecoveryHistory(Context context) {
        super(context, "gdut-recovery.db", null, 1);
    }

    @Override public void onConfigure(SQLiteDatabase db) {
        db.setForeignKeyConstraintsEnabled(true);
    }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE rounds (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_key TEXT, "
            + "started INTEGER NOT NULL, ended INTEGER, retries INTEGER NOT NULL, state TEXT NOT NULL, detail TEXT NOT NULL)");
        db.execSQL("CREATE TABLE attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, round_id INTEGER NOT NULL "
            + "REFERENCES rounds(id) ON DELETE CASCADE, number INTEGER NOT NULL, "
            + "started INTEGER NOT NULL, state TEXT NOT NULL, detail TEXT NOT NULL)");
        db.execSQL("CREATE INDEX attempts_round_number ON attempts(round_id, number)");
    }

    @Override public void onUpgrade(SQLiteDatabase db, int from, int to) {
        throw new SQLiteException("Unsupported connection history schema");
    }

    static final class Round {
        final long id, started, ended, retries;
        final String state, detail;

        Round(Cursor row) {
            id = row.getLong(0);
            started = row.getLong(1);
            ended = row.getLong(2);
            retries = row.getLong(3);
            state = row.getString(4);
            detail = row.getString(5);
        }
    }

    static final class AttemptLog {
        final long number, started;
        final String detail;

        AttemptLog(Cursor row) {
            number = row.getLong(0);
            started = row.getLong(1);
            detail = row.getString(2);
        }
    }

    static final class Attempt {
        final long id, round;
        boolean completed;

        Attempt(long id, long round) {
            this.id = id;
            this.round = round;
        }
    }

    Attempt begin(Store.Profile profile) {
        try {
            SQLiteDatabase db = getWritableDatabase();
            db.beginTransaction();
            try {
                String key = profileKey(profile);
                long started = System.currentTimeMillis();
                long round = -1;
                long number = 0;
                try (Cursor row = db.rawQuery("SELECT id, profile_key, retries FROM rounds WHERE ended IS NULL", null)) {
                    if (row.moveToFirst()) {
                        if (key.equals(row.getString(1))) {
                            round = row.getLong(0);
                            number = row.getLong(2) + 1;
                            markPending(db, round, "上次检查中断后恢复监测。");
                        } else {
                            endRound(db, row.getLong(0), INTERRUPTED, "默认账号设置已更改。");
                        }
                    }
                }
                if (round < 0) {
                    ContentValues values = new ContentValues();
                    values.put("profile_key", key);
                    values.put("started", started);
                    values.put("retries", 0);
                    values.put("state", ACTIVE);
                    values.put("detail", "");
                    round = db.insertOrThrow("rounds", null, values);
                } else {
                    ContentValues values = new ContentValues();
                    values.put("retries", number);
                    db.update("rounds", values, "id=?", ids(round));
                }
                ContentValues values = new ContentValues();
                values.put("round_id", round);
                values.put("number", number);
                values.put("started", started);
                values.put("state", ACTIVE);
                values.put("detail", "正在检查连接。");
                long id = db.insertOrThrow("attempts", null, values);
                db.setTransactionSuccessful();
                return new Attempt(id, round);
            } finally {
                db.endTransaction();
            }
        } catch (SQLiteException ignored) {
            return null;
        }
    }

    void result(Attempt attempt, String state, String detail) {
        if (attempt == null || attempt.completed) return;
        attempt.completed = true;
        try {
            SQLiteDatabase db = getWritableDatabase();
            db.beginTransaction();
            try {
                ContentValues values = new ContentValues();
                values.put("state", state);
                values.put("detail", detail);
                int changed = db.update("attempts", values, "id=? AND state='active'", ids(attempt.id));
                if (changed != 0 && (VERIFIED.equals(state) || BLOCKED.equals(state))) {
                    endRound(db, attempt.round, state, detail);
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        } catch (SQLiteException ignored) {
            // History storage owns no connection state.
        }
    }

    void finish(Store.Profile profile, String state, String detail) {
        try {
            SQLiteDatabase db = getWritableDatabase();
            db.beginTransaction();
            try {
                try (Cursor row = db.rawQuery("SELECT id, profile_key FROM rounds WHERE ended IS NULL", null)) {
                    if (row.moveToFirst()) {
                        boolean matches = profile == null || profileKey(profile).equals(row.getString(1));
                        endRound(db, row.getLong(0), matches ? state : INTERRUPTED,
                            matches ? detail : "默认账号设置已更改。");
                    }
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        } catch (SQLiteException ignored) {
            // History storage owns no connection state.
        }
    }

    private static void endRound(SQLiteDatabase db, long round, String state, String detail) {
        ContentValues closed = new ContentValues();
        closed.putNull("profile_key");
        closed.put("ended", System.currentTimeMillis());
        closed.put("state", state);
        closed.put("detail", detail);
        if (db.update("rounds", closed, "id=? AND ended IS NULL", ids(round)) != 0) {
            markPending(db, round, "本次检查未返回结果。");
        }
    }

    private static void markPending(SQLiteDatabase db, long round, String detail) {
        ContentValues pending = new ContentValues();
        pending.put("state", INTERRUPTED);
        pending.put("detail", detail);
        db.update("attempts", pending, "round_id=? AND state='active'", ids(round));
    }

    List<Round> rounds(long before, int limit) {
        List<Round> rounds = new ArrayList<>();
        try (Cursor rows = getReadableDatabase().rawQuery(
                "SELECT " + ROUND_COLUMNS + " FROM rounds WHERE id<? ORDER BY id DESC LIMIT ?",
                new String[] { Long.toString(before), Integer.toString(limit) })) {
            while (rows.moveToNext()) rounds.add(new Round(rows));
        }
        return rounds;
    }

    Round round(long id) {
        try (Cursor row = getReadableDatabase().rawQuery("SELECT " + ROUND_COLUMNS + " FROM rounds WHERE id=?", ids(id))) {
            return row.moveToFirst() ? new Round(row) : null;
        }
    }

    List<AttemptLog> attempts(long round, long first, int limit) {
        List<AttemptLog> attempts = new ArrayList<>();
        try (Cursor rows = getReadableDatabase().rawQuery(
                "SELECT number, started, detail FROM attempts WHERE round_id=? AND number>=? ORDER BY number LIMIT ?",
                new String[] { Long.toString(round), Long.toString(first), Integer.toString(limit) })) {
            while (rows.moveToNext()) attempts.add(new AttemptLog(rows));
        }
        return attempts;
    }

    void clear() {
        getWritableDatabase().delete("rounds", null, null);
    }

    private static String profileKey(Store.Profile profile) {
        return profile.id + ":" + profile.revision;
    }

    private static String[] ids(long value) {
        return new String[] { Long.toString(value) };
    }
}
