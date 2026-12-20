import time

from std_srvs.srv import SetBool


class Heart:
    def __init__(self, node, srv_name, timeout, callback, log_heartbeat=True):
        self.heartbeat_stamp = 0
        self.callback = callback
        self.timeout = timeout
        self.node = node
        self.log_heartbeat = bool(log_heartbeat)
        self.node.create_timer(1, self.heartbeat_timeout_check)
        self.node.create_service(SetBool, srv_name, self.heartbeat_srv_callback)

    def heartbeat_srv_callback(self, request, response):
        if self.log_heartbeat:
            self.node.get_logger().info('\033[1;32m%s\033[0m' % "♥'")
        if request.data:
            self.heartbeat_stamp = time.time() + self.timeout
        else:
            self.heartbeat_stamp = 0
        response.success = True
        response.message = "start"
        return response

    def heartbeat_timeout_check(self):
        if self.heartbeat_stamp != 0 and self.heartbeat_stamp < time.time():
            self.node.get_logger().debug('\033[1;32m%s\033[0m' % "heartbeat timeout")
            self.heartbeat_stamp = 0
            self.callback(self)
