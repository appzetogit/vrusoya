import admin from 'firebase-admin';
import User from '../models/User.js';
import Admin from '../models/Admin.js';
import Notification from '../models/Notification.js';

const NON_EMPTY_TOKEN_QUERY = { $exists: true, $nin: [null, ''] };

const buildUserTokenQuery = (extraQuery = {}) => ({
  ...extraQuery,
  $or: [
    { fcmtokenweb: NON_EMPTY_TOKEN_QUERY },
    { fcmtokenmobile: NON_EMPTY_TOKEN_QUERY },
    { fcmToken: NON_EMPTY_TOKEN_QUERY }
  ]
});

const extractUserTokens = (user) => (
  [user?.fcmtokenweb, user?.fcmtokenmobile, user?.fcmToken]
    .map((token) => (typeof token === 'string' ? token.trim() : ''))
    .filter(Boolean)
);

const extractAdminTokens = (adminUser) => (
  [adminUser?.fcmToken]
    .map((token) => (typeof token === 'string' ? token.trim() : ''))
    .filter(Boolean)
);

// Initialize Firebase Admin SDK
let firebaseInitialized = false;

const initializeFirebase = () => {
  if (!firebaseInitialized) {
    try {
      // Initialize with environment variables
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n')
        })
      });
      firebaseInitialized = true;
      console.log('Firebase Admin SDK initialized successfully');
    } catch (error) {
      console.error('Firebase initialization error:', error.message);
    }
  }
};

// Send push notification
export const sendNotification = async (req, res) => {
  try {
    initializeFirebase();

    const { heading, message, target } = req.body;

    if (!heading || !message) {
      return res.status(400).json({ error: 'Heading and message are required' });
    }

    // Get target users/admins based on audience selection
    let targetUsers = [];
    let targetAdmins = [];
    
    if (target === 'all') {
      targetUsers = await User.find(buildUserTokenQuery());
      targetAdmins = await Admin.find({
        fcmToken: NON_EMPTY_TOKEN_QUERY
      });
    } else if (target === 'active') {
      // Users active in last 30 days
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      targetUsers = await User.find(buildUserTokenQuery({
        updatedAt: { $gte: thirtyDaysAgo }
      }));
      targetAdmins = await Admin.find({
        fcmToken: NON_EMPTY_TOKEN_QUERY
      });
    } else if (target === 'cart') {
      // For now, send to all users with tokens
      targetUsers = await User.find(buildUserTokenQuery());
      targetAdmins = await Admin.find({
        fcmToken: NON_EMPTY_TOKEN_QUERY
      });
    }

    // Debug: Log all users/admins with any notification token field
    const allUsersWithToken = await User.find({
      $or: [
        { fcmtokenweb: { $exists: true } },
        { fcmtokenmobile: { $exists: true } },
        { fcmToken: { $exists: true } }
      ]
    }).select('email fcmtokenweb fcmtokenmobile fcmToken');
    const allAdminsWithToken = await Admin.find({ fcmToken: { $exists: true } }).select('email fcmToken');
    console.log('DEBUG - Users with notification token fields:', allUsersWithToken.length);
    console.log('DEBUG - Sample user tokens:', allUsersWithToken.map(u => ({
      email: u.email,
      hasWebToken: !!u.fcmtokenweb,
      hasMobileToken: !!u.fcmtokenmobile,
      hasLegacyToken: !!u.fcmToken,
      webPreview: u.fcmtokenweb?.substring(0, 30),
      mobilePreview: u.fcmtokenmobile?.substring(0, 30)
    })));
    console.log('DEBUG - Admins with fcmToken field:', allAdminsWithToken.length);
    console.log('DEBUG - Admin token samples:', allAdminsWithToken.map(a => ({ email: a.email, hasToken: !!a.fcmToken, tokenPreview: a.fcmToken?.substring(0, 30) })));
    console.log('DEBUG - Target users found:', targetUsers.length);
    console.log('DEBUG - Target admins found:', targetAdmins.length);

    const recipients = [...targetUsers, ...targetAdmins];

    if (recipients.length === 0) {
      return res.status(400).json({ error: 'No recipients found with notification tokens. Users must grant permission first and admins must be logged in with notifications enabled.' });
    }

    // Extract and dedupe FCM tokens across users/admins
    const tokens = [...new Set([
      ...targetUsers.flatMap(extractUserTokens),
      ...targetAdmins.flatMap(extractAdminTokens)
    ])];

    if (tokens.length === 0) {
      return res.status(400).json({ error: 'No valid tokens found' });
    }

    // Prepare notification payload
    const payload = {
      notification: {
        title: heading,
        body: message,
      },
      data: {
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
        heading,
        message
      }
    };

    // Send notifications
    let successCount = 0;
    let failureCount = 0;

    // Send in batches of 500 (FCM limit)
    const batchSize = 500;
    for (let i = 0; i < tokens.length; i += batchSize) {
      const batch = tokens.slice(i, i + batchSize);
      
      try {
        const response = await admin.messaging().sendEachForMulticast({
          tokens: batch,
          notification: payload.notification,
          data: payload.data
        });
        
        console.log('DEBUG - FCM Response:', {
          successCount: response.successCount,
          failureCount: response.failureCount,
          responses: response.responses.map((r, i) => ({ 
            success: r.success, 
            error: r.error?.message,
            token: batch[i]?.substring(0, 20) 
          }))
        });
        
        successCount += response.successCount;
        failureCount += response.failureCount;
      } catch (error) {
        console.error('Batch send error:', error);
        failureCount += batch.length;
      }
    }

    // Save notification history
    const notificationRecord = new Notification({
      heading,
      message,
      target,
      sentTo: recipients.map((entry) => entry._id),
      sentCount: tokens.length,
      successCount,
      failureCount,
      status: failureCount === 0 ? 'sent' : (successCount === 0 ? 'failed' : 'partial')
    });

    await notificationRecord.save();

    res.json({
      success: true,
      message: `Notification sent successfully to ${successCount} users`,
      stats: {
        total: tokens.length,
        success: successCount,
        failed: failureCount
      }
    });

  } catch (error) {
    console.error('Send notification error:', error);
    res.status(500).json({ error: error.message });
  }
};

// Get notification history
export const getNotificationHistory = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const [notifications, total] = await Promise.all([
      Notification.find()
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .select('heading message target sentCount successCount failureCount status createdAt'),
      Notification.countDocuments()
    ]);

    res.json({
      notifications,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Get notification history error:', error);
    res.status(500).json({ error: error.message });
  }
};

// Public notification feed (latest broadcasts)
export const getPublicNotificationFeed = async (req, res) => {
  try {
    const notifications = await Notification.find()
      .sort({ createdAt: -1 })
      .limit(50)
      .select('heading message target createdAt');

    res.json(notifications);
  } catch (error) {
    console.error('Get public notification feed error:', error);
    res.status(500).json({ error: error.message });
  }
};

// Delete a notification from history
export const deleteNotification = async (req, res) => {
  try {
    const { id } = req.params;

    const deleted = await Notification.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    return res.json({ success: true, message: 'Notification deleted successfully' });
  } catch (error) {
    console.error('Delete notification error:', error);
    return res.status(500).json({ error: error.message });
  }
};
