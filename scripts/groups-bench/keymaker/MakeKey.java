package com.ryspa.mousse.benchkeys;

import android.app.Activity;
import android.app.Instrumentation;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.math.BigInteger;
import java.security.KeyPairGenerator;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;

/**
 * For the Groups bench only. The phone app cannot make its own device key for a private server yet, and it signs only
 * with keys of its own Android Keystore. This runs inside the debug app, makes one there and reports the public half.
 * The private half never leaves the Keystore.
 */
public class MakeKey extends Instrumentation {
    private Bundle arguments;

    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        this.arguments = arguments;
        start();
    }

    @Override
    public void onStart() {
        Bundle result = new Bundle();
        try {
            KeyPairGenerator maker = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
            maker.initialize(new KeyGenParameterSpec.Builder(arguments.getString("alias"), KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256).build());
            ECPublicKey key = (ECPublicKey) maker.generateKeyPair().getPublic();
            result.putString("publicKey", "04" + hex(key.getW().getAffineX()) + hex(key.getW().getAffineY()));
            finish(Activity.RESULT_OK, result);
        } catch (Exception error) {
            result.putString("error", error.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    private static String hex(BigInteger number) {
        return String.format("%064x", number);
    }
}
