import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:yaskapp_mobile/src/core/config/api_config.dart';
import 'package:yaskapp_mobile/src/features/auth/auth_api_client.dart';
import 'package:yaskapp_mobile/src/features/auth/country_selector.dart';
import 'package:yaskapp_mobile/src/features/auth/forgot_password_screen.dart';
import 'package:yaskapp_mobile/src/features/auth/auth_screen.dart';
import 'package:yaskapp_mobile/src/features/account_deletion/account_deletion_screen.dart';

void main() {
  testWidgets(
      'login screen exposes deletion-only access without authenticating',
      (tester) async {
    var authenticated = false;
    await tester.pumpWidget(MaterialApp(
      home: AuthScreen(
        authApiClient: AuthApiClient(
          config: const ApiConfig(baseUrl: 'http://api.test'),
          httpClient: MockClient((_) async => http.Response('{}', 500)),
        ),
        onAuthenticated: (_) => authenticated = true,
      ),
    ));
    await tester.pumpAndSettle();

    await tester.ensureVisible(find.text('Delete account'));
    await tester.tap(find.text('Delete account'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));

    expect(find.byType(AccountDeletionScreen), findsOneWidget);
    expect(find.text('Email or username'), findsWidgets);
    expect(authenticated, isFalse);
  });

  testWidgets('does not select a country by default', (tester) async {
    tester.view.physicalSize = const Size(412, 915);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    await tester.pumpWidget(
      MaterialApp(
        home: AuthScreen(
          authApiClient: AuthApiClient(
            config: const ApiConfig(baseUrl: 'http://api.test'),
            httpClient: MockClient((_) async => http.Response('{}', 500)),
          ),
          onAuthenticated: (_) {},
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('Sign Up'));
    await tester.pumpAndSettle();

    expect(
      tester
          .widget<CountrySelectorField>(find.byType(CountrySelectorField))
          .value,
      isNull,
    );
    expect(
      tester
          .widget<FilledButton>(
            find.widgetWithText(FilledButton, 'REGISTER'),
          )
          .onPressed,
      isNull,
    );
  });

  testWidgets('keeps selected country after registration error',
      (tester) async {
    tester.view.physicalSize = const Size(800, 1200);
    tester.view.devicePixelRatio = 1;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final client = AuthApiClient(
      config: const ApiConfig(baseUrl: 'http://api.test'),
      httpClient: MockClient((request) async {
        return http.Response(
          jsonEncode({
            'error': 'conflict',
            'message': 'Email or username is already taken.',
          }),
          409,
        );
      }),
    );

    await tester.pumpWidget(
      MaterialApp(
        home: AuthScreen(
          authApiClient: client,
          onAuthenticated: (_) {},
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.ensureVisible(find.text('Sign Up'));
    await tester.tap(find.text('Sign Up'));
    await tester.pumpAndSettle();

    await tester.drag(
      find.byType(SingleChildScrollView),
      const Offset(0, -400),
    );
    await tester.pumpAndSettle();
    final countrySelector = find.descendant(
      of: find.byType(CountrySelectorField),
      matching: find.byType(InkWell),
    );
    await tester.ensureVisible(countrySelector);
    await tester.tap(countrySelector);
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(ListTile, 'Belarus'));
    await tester.pumpAndSettle();

    final fields = find.byType(TextFormField);
    await tester.enterText(fields.at(0), 'user@example.com');
    await tester.enterText(fields.at(1), 'user_123');
    await tester.enterText(fields.at(2), 'Test User');
    await tester.enterText(fields.at(3), 'password123');
    final registerButton = find.widgetWithText(FilledButton, 'REGISTER');
    await tester.ensureVisible(registerButton);
    await tester.tap(registerButton);
    await tester.pumpAndSettle();

    expect(find.text('Email or username is already taken.'), findsOneWidget);
    expect(find.text('Belarus'), findsOneWidget);
  });

  testWidgets('tapping Forgot password opens ForgotPasswordScreen with email',
      (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: AuthScreen(
          authApiClient: AuthApiClient(
            config: const ApiConfig(baseUrl: 'http://api.test'),
            httpClient: MockClient((_) async => http.Response('{}', 500)),
          ),
          onAuthenticated: (_) {},
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.enterText(
      find.byType(TextFormField).first,
      'member@example.com',
    );
    await tester.ensureVisible(find.text('Forgot password?'));
    await tester.tap(find.text('Forgot password?'));
    await tester.pumpAndSettle();

    expect(find.byType(ForgotPasswordScreen), findsOneWidget);
    expect(find.text('RESET PASSWORD'), findsOneWidget);
    expect(find.text('member@example.com'), findsOneWidget);
  });
}
