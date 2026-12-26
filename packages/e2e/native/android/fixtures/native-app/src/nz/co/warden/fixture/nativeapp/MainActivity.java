package nz.co.warden.fixture.nativeapp;

import android.app.Activity;
import android.os.Bundle;
import android.text.Editable;
import android.text.TextWatcher;
import android.widget.EditText;
import android.widget.TextView;

/** A counter and an echoing text field in plain Android views, for driving with `warden ui`. */
public final class MainActivity extends Activity {
    private int count;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setContentView(R.layout.main);
        TextView counter = findViewById(R.id.native_count);
        findViewById(R.id.native_increment).setOnClickListener(view -> counter.setText("count " + (++count)));
        TextView echo = findViewById(R.id.native_echo);
        EditText input = findViewById(R.id.native_input);
        input.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence text, int start, int before, int after) {}

            @Override
            public void onTextChanged(CharSequence text, int start, int before, int after) {
                echo.setText("echo: " + text);
            }

            @Override
            public void afterTextChanged(Editable text) {}
        });
    }
}
